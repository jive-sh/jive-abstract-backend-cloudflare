import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Record } from "effect";
import { OSPlatform, type IOSPlatform, type OSPlatformImpl, type PipelineContext, type ProcessResult, type SpawnProcessInput } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JIVE_ALCHEMY_OFFLINE_STATE_ENV } from "../../alchemy";
import type { HttpFetch } from "./credentials";
import { DEFAULT_CLOUDFLARE_CONFIG, type CloudflareConfig } from "./manifest";
import { BUILD_MANIFEST_FILE, auditBackend, buildBackend, deployBackend, verifyBuildArtifacts } from "./operations";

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
): {
  readonly layer: Layer.Layer<Layer.Success<typeof OSPlatformImpl.Layer>>;
  readonly calls: ReadonlyArray<SpawnProcessInput>;
} {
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

function makeFixtureBackendDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cf-alchemy-ops-"));
  mkdirSync(join(dir, "src", "workers"), { recursive: true });
  writeFileSync(
    join(dir, "alchemy.run.ts"),
    'import { defineCloudflareBackend } from "jive-abstract-backend-cloudflare";\nexport default defineCloudflareBackend("jive-edge");\n',
  );
  writeFileSync(join(dir, "src", "workers", "api.ts"), 'export default { fetch() { return new Response("ok"); } };\n');
  return dir;
}

const unusedFetch: HttpFetch = async () => {
  throw new Error("live fetch must never run in unit tests");
};

describe("auditBackend (cicd audit)", () => {
  test("passes valid alchemy.run.ts and src/workers/*.ts with no plaintext secrets", async () => {
    const dir = makeFixtureBackendDir();
    try {
      const audited = await Effect.runPromise(auditBackend(dir, DEFAULT_CLOUDFLARE_CONFIG).pipe(Effect.provide(BunFileSystem.layer)));
      expect(audited.stackEntrypoint.relativePath).toBe("alchemy.run.ts");
      expect(audited.workers.map((worker) => worker.name)).toEqual(["api"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails when alchemy.run.ts or a worker contains hardcoded plaintext secrets", async () => {
    const dir = makeFixtureBackendDir();
    try {
      writeFileSync(
        join(dir, "src", "workers", "api.ts"),
        'const JWT_SECRET = "hardcoded-secret-value-1234";\nexport default { fetch() { return new Response(JWT_SECRET); } };\n',
      );
      const err = await Effect.runPromise(Effect.flip(auditBackend(dir, DEFAULT_CLOUDFLARE_CONFIG).pipe(Effect.provide(BunFileSystem.layer))));
      expect(err).toContain("Plaintext secret(s) detected");
      expect(err).toContain("JWT_SECRET");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildBackend (cicd build)", () => {
  test("runs offline Alchemy verification when Cloudflare credentials are absent and emits dist/alchemy-build.json", async () => {
    const dir = makeFixtureBackendDir();
    try {
      const fakeOs = makeFakeOSPlatform(dir, () => ({
        exitCode: 0,
        stdout: '{"stackName":"jive-edge"}',
        stderr: "",
      }));
      const layer = Layer.mergeAll(BunFileSystem.layer, fakeOs.layer);

      const result = await Effect.runPromise(
        buildBackend({
          rootDir: dir,
          packageName: "jive-edge",
          cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
          env: { PATH: "/usr/bin" },
        }).pipe(Effect.provide(layer)),
      );

      expect(result.mode).toBe("offline-plan");
      expect(result.manifestPath).toBe(join(dir, "dist", BUILD_MANIFEST_FILE));
      expect(existsSync(result.manifestPath)).toBe(true);
      const manifestText = readFileSync(result.manifestPath, "utf8");
      expect(manifestText).toContain('"packageName": "jive-edge"');
      expect(manifestText).toContain('"name": "api"');

      expect(fakeOs.calls).toHaveLength(1);
      const maybeCall = Option.fromUndefinedOr(fakeOs.calls[0]);
      expect(Option.isSome(maybeCall)).toBe(true);
      if (Option.isSome(maybeCall)) {
        expect(maybeCall.value.command).toBe("bun");
        expect(Option.fromUndefinedOr(maybeCall.value.args[0])).toEqual(Option.some("-e"));
        expect(Option.fromUndefinedOr(maybeCall.value.args[2])).toEqual(Option.some("alchemy.run.ts"));
        expect(Option.fromUndefinedOr(maybeCall.value.args[3])).toEqual(Option.some("ci"));
        expect(Option.isSome(maybeCall.value.maybeEnv)).toBe(true);
        if (Option.isSome(maybeCall.value.maybeEnv)) {
          expect(Record.get(maybeCall.value.maybeEnv.value, JIVE_ALCHEMY_OFFLINE_STATE_ENV)).toEqual(Option.some("1"));
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runs live alchemy plan --no-input when Cloudflare credentials are present", async () => {
    const dir = makeFixtureBackendDir();
    try {
      const fakeOs = makeFakeOSPlatform(dir, () => ({
        exitCode: 0,
        stdout: "Plan ready",
        stderr: "",
      }));
      const layer = Layer.mergeAll(BunFileSystem.layer, fakeOs.layer);

      const result = await Effect.runPromise(
        buildBackend({
          rootDir: dir,
          packageName: "jive-edge",
          cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
          env: {
            CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
            CLOUDFLARE_API_TOKEN: "cf-plan-token",
          },
        }).pipe(Effect.provide(layer)),
      );

      expect(result.mode).toBe("live-plan");
      expect(fakeOs.calls).toHaveLength(1);
      const maybeCall = Option.fromUndefinedOr(fakeOs.calls[0]);
      expect(Option.isSome(maybeCall)).toBe(true);
      if (Option.isSome(maybeCall)) {
        expect(maybeCall.value.command).toBe("bun");
        expect(maybeCall.value.args).toEqual(["x", "alchemy", "plan", "--no-input", "--stage", "ci"]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails cleanly when Alchemy verification exits non-zero", async () => {
    const dir = makeFixtureBackendDir();
    try {
      const fakeOs = makeFakeOSPlatform(dir, () => ({
        exitCode: 1,
        stdout: "",
        stderr: "Stack evaluation error",
      }));
      const layer = Layer.mergeAll(BunFileSystem.layer, fakeOs.layer);

      const err = await Effect.runPromise(
        Effect.flip(
          buildBackend({
            rootDir: dir,
            packageName: "jive-edge",
            cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
            env: {},
          }).pipe(Effect.provide(layer)),
        ),
      );
      expect(err).toContain("alchemy offline plan exited with code 1");
      expect(err).toContain("Stack evaluation error");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("verifyBuildArtifacts (cicd upload-artifacts)", () => {
  test("verifies dist/ and dist/alchemy-build.json manifest", async () => {
    const dir = makeFixtureBackendDir();
    try {
      const missingErr = await Effect.runPromise(
        Effect.flip(
          verifyBuildArtifacts({
            rootDir: dir,
            cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
          }).pipe(Effect.provide(BunFileSystem.layer)),
        ),
      );
      expect(missingErr).toContain("is missing");

      const fakeOs = makeFakeOSPlatform(dir, () => ({
        exitCode: 0,
        stdout: "{}",
        stderr: "",
      }));
      await Effect.runPromise(
        buildBackend({
          rootDir: dir,
          packageName: "jive-edge",
          cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
          env: {},
        }).pipe(Effect.provide(Layer.mergeAll(BunFileSystem.layer, fakeOs.layer))),
      );

      const verified = await Effect.runPromise(
        verifyBuildArtifacts({
          rootDir: dir,
          cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
        }).pipe(Effect.provide(BunFileSystem.layer)),
      );
      expect(verified.fileCount).toBe(1);
      expect(verified.manifest.packageName).toBe("jive-edge");
      expect(verified.manifest.workers).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("deployBackend (cicd deploy)", () => {
  test("runs alchemy deploy --yes --no-input --stage <stage> with mocked OSPlatform and env credentials", async () => {
    const dir = makeFixtureBackendDir();
    try {
      const fakeOs = makeFakeOSPlatform(dir, () => ({
        exitCode: 0,
        stdout: "Deployed",
        stderr: "",
      }));
      const layer = Layer.mergeAll(BunFileSystem.layer, fakeOs.layer);
      const masked: Array<string> = [];

      const cloudflare: CloudflareConfig = {
        ...DEFAULT_CLOUDFLARE_CONFIG,
        environments: Option.some({
          Production: {
            url: Option.none(),
            stage: Option.some("prod"),
            connection: Option.none(),
            requiredSecrets: Option.none(),
            adopt: Option.some(true),
            force: Option.none(),
          },
        }),
      };

      const result = await Effect.runPromise(
        deployBackend({
          rootDir: dir,
          packageName: "jive-edge",
          cloudflare,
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
          now: () => 1_000,
          maskSecret: (secret) => {
            masked.push(secret);
          },
        }).pipe(Effect.provide(layer)),
      );

      expect(result).toEqual({
        packageName: "jive-edge",
        stackEntrypoint: "alchemy.run.ts",
        environment: "Production",
        stage: "prod",
        credentialsSource: "environment",
        workerCount: 1,
      });
      expect(masked).toEqual(["cf-secret-token"]);

      expect(fakeOs.calls).toHaveLength(1);
      const maybeCall = Option.fromUndefinedOr(fakeOs.calls[0]);
      expect(Option.isSome(maybeCall)).toBe(true);
      if (Option.isSome(maybeCall)) {
        expect(maybeCall.value.command).toBe("bun");
        expect(maybeCall.value.args).toEqual(["x", "alchemy", "deploy", "--yes", "--no-input", "--stage", "prod", "--adopt"]);
        expect(Option.isSome(maybeCall.value.maybeEnv)).toBe(true);
        if (Option.isSome(maybeCall.value.maybeEnv)) {
          expect(Record.get(maybeCall.value.maybeEnv.value, "CLOUDFLARE_ACCOUNT_ID")).toEqual(Option.some(VALID_ACCOUNT_ID));
          expect(Record.get(maybeCall.value.maybeEnv.value, "CLOUDFLARE_API_TOKEN")).toEqual(Option.some("cf-secret-token"));
          expect(Record.get(maybeCall.value.maybeEnv.value, "ALCHEMY_STAGE")).toEqual(Option.some("prod"));
          expect(Record.get(maybeCall.value.maybeEnv.value, "ACTIONS_ID_TOKEN_REQUEST_TOKEN")).toEqual(Option.none());
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("issues Jive OIDC credentials and invokes alchemy deploy without hitting live Cloudflare", async () => {
    const dir = makeFixtureBackendDir();
    try {
      const fakeOs = makeFakeOSPlatform(dir, () => ({
        exitCode: 0,
        stdout: "Deployed",
        stderr: "",
      }));
      const layer = Layer.mergeAll(BunFileSystem.layer, fakeOs.layer);

      const mockFetch: HttpFetch = async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("https://oidc.github.invalid/token")) return Response.json({ value: "oidc-jwt" });
        if (url === "https://api.jive.sh/api/query")
          return Response.json({
            status: "success",
            value: "https://jive-sh.convex.cloud",
          });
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
        return new Response("unexpected", { status: 500 });
      };

      const result = await Effect.runPromise(
        deployBackend({
          rootDir: dir,
          packageName: "jive-edge",
          cloudflare: {
            ...DEFAULT_CLOUDFLARE_CONFIG,
            connection: Option.some("cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft"),
          },
          environment: "Production",
          context: PIPELINE_CONTEXT,
          env: {
            ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.invalid/token",
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "actions-bearer",
          },
          fetchFn: mockFetch,
          now: () => 5_000,
          maskSecret: () => {},
        }).pipe(Effect.provide(layer)),
      );

      expect(result.credentialsSource).toBe("jive-oidc");
      expect(result.stage).toBe("production");
      expect(fakeOs.calls).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
