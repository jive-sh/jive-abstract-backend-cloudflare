import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Record } from "effect";
import { OSPlatform, type OSPlatformImpl, type IOSPlatform, type PipelineContext, type ProcessResult, type SpawnProcessInput } from "jive-abstract-library";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpFetch } from "./credentials";
import { DEFAULT_CLOUDFLARE_CONFIG, type CloudflareConfig } from "./manifest";
import { auditWranglerConfig, buildWorker, deployWorker, verifyDistArtifacts } from "./operations";

const VALID_ACCOUNT_ID = "abcdef0123456789abcdef0123456789";

const PIPELINE_CONTEXT: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "edge" },
  sourceBranch: "main",
  sourceCommitSha: "1234567890abcdef1234567890abcdef12345678",
  event: { type: "COMMIT" },
};

function makeFakeOSPlatform(
  cwd: string,
  onSpawn: (input: SpawnProcessInput) => ProcessResult,
): { readonly layer: Layer.Layer<Layer.Success<typeof OSPlatformImpl.Layer>>; readonly calls: ReadonlyArray<SpawnProcessInput> } {
  const calls: Array<SpawnProcessInput> = [];
  const impl: IOSPlatform = {
    *spawnProcess(input) {
      calls.push(input);
      return onSpawn(input);
    },
    *runDetached() {
      return 0;
    },
    *startDetached() {
      return;
    },
    *compileExecutable() {
      return;
    },
    *findExecutable() {
      return Option.none();
    },
    *findExecutableOnSearchPath() {
      return Option.none();
    },
    *getCurrentDirectory() {
      return cwd;
    },
    *getCurrentPlatform() {
      return { os: "linux", cpu: "x64" };
    },
    *requireEnv(name) {
      return yield* Effect.fail(`Missing env ${name}`);
    },
    *readEnv() {
      return Option.none();
    },
    *getHomeDirectory() {
      return cwd;
    },
    *getExecutablePath() {
      return join(cwd, "jive-backend-cloudflare");
    },
  };
  return {
    layer: Layer.succeed(OSPlatform, impl),
    calls,
  };
}

function makeFixtureWorkerDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cf-ops-test-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    `{
      "name": "jive-edge",
      "main": "src/index.ts",
      "compatibility_date": "2026-09-01",
      "vars": {
        "SERVICE": "jive-edge"
      },
      "d1_databases": [
        {
          "binding": "DB",
          "database_name": "jive-edge-db",
          "database_id": "11111111-2222-3333-4444-555555555555",
          "migrations_dir": "migrations"
        }
      ],
      "routes": [
        { "pattern": "edge.jive.sh", "custom_domain": true }
      ]
    }\n`,
  );
  mkdirSync(join(dir, "migrations"), { recursive: true });
  writeFileSync(join(dir, "migrations", "0001_initial.sql"), "CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);\n");
  return dir;
}

const unusedFetch: HttpFetch = async () => {
  throw new Error("live fetch must never run in unit tests");
};

describe("buildWorker (cicd build)", () => {
  test("validates wrangler.jsonc and invokes wrangler deploy --dry-run --outdir dist", async () => {
    const dir = makeFixtureWorkerDir();
    try {
      const fakeOs = makeFakeOSPlatform(dir, () => ({ exitCode: 0, stdout: "Total Upload: 12 KiB", stderr: "" }));
      const layer = Layer.mergeAll(BunFileSystem.layer, fakeOs.layer);

      const result = await Effect.runPromise(buildWorker({ rootDir: dir, cloudflare: DEFAULT_CLOUDFLARE_CONFIG }).pipe(Effect.provide(layer)));

      expect(result.loaded.config.name).toBe("jive-edge");
      expect(result.outDir).toBe(join(dir, "dist"));
      expect(fakeOs.calls).toHaveLength(1);
      const maybeCall = Option.fromUndefinedOr(fakeOs.calls[0]);
      expect(Option.isSome(maybeCall)).toBe(true);
      if (Option.isSome(maybeCall)) {
        expect(maybeCall.value.command).toBe("bun");
        expect(maybeCall.value.args).toEqual(["x", "wrangler", "deploy", "--dry-run", "--outdir", "dist"]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails cleanly when wrangler dry-run exits non-zero", async () => {
    const dir = makeFixtureWorkerDir();
    try {
      const fakeOs = makeFakeOSPlatform(dir, () => ({ exitCode: 1, stdout: "", stderr: "Bundle error: missing entry" }));
      const layer = Layer.mergeAll(BunFileSystem.layer, fakeOs.layer);

      const err = await Effect.runPromise(Effect.flip(buildWorker({ rootDir: dir, cloudflare: DEFAULT_CLOUDFLARE_CONFIG }).pipe(Effect.provide(layer))));
      expect(err).toContain("wrangler deploy --dry-run exited with code 1");
      expect(err).toContain("Bundle error: missing entry");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("auditWranglerConfig (cicd audit)", () => {
  test("passes valid wrangler config with no plaintext secrets", async () => {
    const dir = makeFixtureWorkerDir();
    try {
      const loaded = await Effect.runPromise(auditWranglerConfig(dir, DEFAULT_CLOUDFLARE_CONFIG).pipe(Effect.provide(BunFileSystem.layer)));
      expect(loaded.config.name).toBe("jive-edge");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails when wrangler config contains plaintext secrets in vars", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-audit-secret-"));
    try {
      writeFileSync(
        join(dir, "wrangler.toml"),
        `name = "leaky"\nmain = "src/index.ts"\ncompatibility_date = "2026-09-01"\n[vars]\nJWT_SECRET = "plain-secret"\n`,
      );
      const err = await Effect.runPromise(Effect.flip(auditWranglerConfig(dir, DEFAULT_CLOUDFLARE_CONFIG).pipe(Effect.provide(BunFileSystem.layer))));
      expect(err).toContain("Plaintext secret(s) forbidden");
      expect(err).toContain("vars.JWT_SECRET");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("verifyDistArtifacts (cicd upload-artifacts)", () => {
  test("succeeds when dist/ contains built Worker files", async () => {
    const dir = makeFixtureWorkerDir();
    try {
      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(join(dir, "dist", "index.js"), "export default { fetch() { return new Response('ok'); } };\n");

      const result = await Effect.runPromise(
        verifyDistArtifacts({ rootDir: dir, cloudflare: DEFAULT_CLOUDFLARE_CONFIG }).pipe(Effect.provide(BunFileSystem.layer)),
      );
      expect(result.fileCount).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails when dist/ is missing or empty", async () => {
    const dir = makeFixtureWorkerDir();
    try {
      const missingErr = await Effect.runPromise(
        Effect.flip(verifyDistArtifacts({ rootDir: dir, cloudflare: DEFAULT_CLOUDFLARE_CONFIG }).pipe(Effect.provide(BunFileSystem.layer))),
      );
      expect(missingErr).toContain("is missing");

      mkdirSync(join(dir, "dist"), { recursive: true });
      const emptyErr = await Effect.runPromise(
        Effect.flip(verifyDistArtifacts({ rootDir: dir, cloudflare: DEFAULT_CLOUDFLARE_CONFIG }).pipe(Effect.provide(BunFileSystem.layer))),
      );
      expect(emptyErr).toContain("is empty");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("deployWorker (cicd deploy)", () => {
  test("applies D1 migrations and runs wrangler deploy with mocked OSPlatform and env credentials", async () => {
    const dir = makeFixtureWorkerDir();
    try {
      const fakeOs = makeFakeOSPlatform(dir, () => ({ exitCode: 0, stdout: "ok", stderr: "" }));
      const layer = Layer.mergeAll(BunFileSystem.layer, fakeOs.layer);
      const masked: Array<string> = [];

      const result = await Effect.runPromise(
        deployWorker({
          rootDir: dir,
          cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
          environment: "Production",
          context: PIPELINE_CONTEXT,
          env: {
            PATH: "/usr/bin",
            CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
            CLOUDFLARE_API_TOKEN: "cf-secret-token",
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "must-be-stripped",
            ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.invalid",
          },
          fetchFn: unusedFetch,
          sleep: async () => {},
          now: () => 1_000,
          maskSecret: (secret) => {
            masked.push(secret);
          },
        }).pipe(Effect.provide(layer)),
      );

      expect(result.workerName).toBe("jive-edge");
      expect(result.credentialsSource).toBe("environment");
      expect(result.appliedMigrations).toHaveLength(1);
      expect(masked).toEqual(["cf-secret-token"]);

      expect(fakeOs.calls).toHaveLength(2);
      const maybeFirstCall = Option.fromUndefinedOr(fakeOs.calls[0]);
      const maybeSecondCall = Option.fromUndefinedOr(fakeOs.calls[1]);
      expect(Option.isSome(maybeFirstCall)).toBe(true);
      expect(Option.isSome(maybeSecondCall)).toBe(true);
      if (Option.isSome(maybeFirstCall) && Option.isSome(maybeSecondCall)) {
        expect(maybeFirstCall.value.args).toEqual(["x", "wrangler", "d1", "migrations", "apply", "jive-edge-db", "--remote"]);
        expect(maybeSecondCall.value.args).toEqual(["x", "wrangler", "deploy"]);

        const maybeDeployEnv = maybeSecondCall.value.maybeEnv;
        expect(Option.isSome(maybeDeployEnv)).toBe(true);
        if (Option.isSome(maybeDeployEnv)) {
          expect(Record.get(maybeDeployEnv.value, "CLOUDFLARE_ACCOUNT_ID")).toEqual(Option.some(VALID_ACCOUNT_ID));
          expect(Record.get(maybeDeployEnv.value, "CLOUDFLARE_API_TOKEN")).toEqual(Option.some("cf-secret-token"));
          expect(Record.get(maybeDeployEnv.value, "ACTIONS_ID_TOKEN_REQUEST_TOKEN")).toEqual(Option.none());
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("issues Jive OIDC credentials, waits for D1 propagation, and deploys without hitting live Cloudflare", async () => {
    const dir = makeFixtureWorkerDir();
    try {
      const fakeOs = makeFakeOSPlatform(dir, () => ({ exitCode: 0, stdout: "ok", stderr: "" }));
      const layer = Layer.mergeAll(BunFileSystem.layer, fakeOs.layer);
      let d1Probed = false;

      const mockFetch: HttpFetch = async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("https://oidc.github.invalid/token")) return Response.json({ value: "oidc-jwt" });
        if (url === "https://api.jive.sh/api/query") return Response.json({ status: "success", value: "https://jive-sh.convex.cloud" });
        if (url === "https://jive-sh.convex.site/ci/connectors/issue") {
          return Response.json({
            status: "issued",
            expiresAt: 60_000,
            variables: {
              CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
              CLOUDFLARE_API_TOKEN: "oidc-cf-token",
            },
          });
        }
        if (url.includes("/d1/database/11111111-2222-3333-4444-555555555555/query")) {
          d1Probed = true;
          return Response.json({ success: true });
        }
        return new Response("unexpected url", { status: 500 });
      };

      const cloudflare: CloudflareConfig = {
        ...DEFAULT_CLOUDFLARE_CONFIG,
        connection: Option.some("cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft"),
      };

      const result = await Effect.runPromise(
        deployWorker({
          rootDir: dir,
          cloudflare,
          environment: "Production",
          context: PIPELINE_CONTEXT,
          env: {
            ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.invalid/token",
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "actions-bearer",
          },
          fetchFn: mockFetch,
          sleep: async () => {},
          now: () => 5_000,
          maskSecret: () => {},
        }).pipe(Effect.provide(layer)),
      );

      expect(d1Probed).toBe(true);
      expect(result.credentialsSource).toBe("jive-oidc");
      expect(fakeOs.calls).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skips D1 migrations when d1Migrations is false and stops if migration fails", async () => {
    const dir = makeFixtureWorkerDir();
    try {
      const skipOs = makeFakeOSPlatform(dir, () => ({ exitCode: 0, stdout: "ok", stderr: "" }));
      const skipResult = await Effect.runPromise(
        deployWorker({
          rootDir: dir,
          cloudflare: { ...DEFAULT_CLOUDFLARE_CONFIG, d1Migrations: Option.some(false) },
          environment: "Production",
          context: PIPELINE_CONTEXT,
          env: { CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID, CLOUDFLARE_API_TOKEN: "cf-token" },
          fetchFn: unusedFetch,
          sleep: async () => {},
          now: () => 1_000,
          maskSecret: () => {},
        }).pipe(Effect.provide(Layer.mergeAll(BunFileSystem.layer, skipOs.layer))),
      );
      expect(skipResult.appliedMigrations).toEqual([]);
      expect(skipOs.calls).toHaveLength(1);
      const maybeSkipCall = Option.fromUndefinedOr(skipOs.calls[0]);
      expect(Option.isSome(maybeSkipCall)).toBe(true);
      if (Option.isSome(maybeSkipCall)) {
        expect(maybeSkipCall.value.args).toEqual(["x", "wrangler", "deploy"]);
      }

      const failOs = makeFakeOSPlatform(dir, () => ({ exitCode: 1, stdout: "", stderr: "SQL syntax error" }));
      const failErr = await Effect.runPromise(
        Effect.flip(
          deployWorker({
            rootDir: dir,
            cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
            environment: "Production",
            context: PIPELINE_CONTEXT,
            env: { CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID, CLOUDFLARE_API_TOKEN: "cf-token" },
            fetchFn: unusedFetch,
            sleep: async () => {},
            now: () => 1_000,
            maskSecret: () => {},
          }).pipe(Effect.provide(Layer.mergeAll(BunFileSystem.layer, failOs.layer))),
        ),
      );
      expect(failErr).toContain("wrangler d1 migrations apply jive-edge-db exited with code 1");
      expect(failOs.calls).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
