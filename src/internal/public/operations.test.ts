import { describe, expect, spyOn, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Record } from "effect";
import { OSPlatform, type IOSPlatform, type OSPlatformImpl, type PipelineContext, type ProcessResult, type SpawnProcessInput } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JIVE_ALCHEMY_OFFLINE_STATE_ENV } from "../../alchemy";
import { JIVE_CLOUDFLARE_D1_READINESS_IDS_ENV, type HttpFetch } from "./credentials";
import { DEFAULT_CLOUDFLARE_CONFIG, DEFAULT_CLOUDFLARE_ENVIRONMENT_CONFIG, type CloudflareConfig } from "./manifest";
import {
  BUILD_MANIFEST_FILE,
  DEFAULT_DEPLOY_RUNTIME,
  auditBackend,
  buildBackend,
  deployBackend,
  maskSecretCommand,
  resolveD1ReadinessConfig,
  verifyBuildArtifacts,
} from "./operations";

const VALID_ACCOUNT_ID = "abcdef0123456789abcdef0123456789";
const VALID_D1_ID = "12345678-1234-1234-1234-123456789abc";
const VALID_CI_SESSION_TOKEN = "jive_org_ci.eyJ2IjoxfQ.macsig456";
const BOUND_CONNECTION_ID = "cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft";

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

function makeDiscoveredCatalogEnvelope() {
  return {
    status: "success",
    value: {
      status: "discovered",
      organization: "jive-sh",
      canManage: false,
      connectors: [
        {
          connector: "cloudflare",
          mount: "cloudflare",
          name: "Cloudflare",
          providers: [{ provider: "backend-host", resourceTypes: [{ name: "deployment" }] }],
          connections: [
            {
              ref: "cloudflare.default",
              connector: "cloudflare",
              id: "default",
              mount: "cloudflare",
              connectionId: BOUND_CONNECTION_ID,
              enabled: [{ provider: "backend-host", resourceType: "deployment" }],
            },
          ],
        },
      ],
      defaults: {},
      bindings: [
        {
          scopeKind: "repository",
          scopeId: "421",
          provider: "backend-host",
          resource: "deployment",
          ref: "cloudflare.default",
          connectionId: BOUND_CONNECTION_ID,
        },
      ],
    },
  };
}

const unusedFetch: HttpFetch = async () => {
  throw new Error("live fetch must never run in unit tests");
};

const noopSleep = async () => {};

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

describe("resolveD1ReadinessConfig & deployBackend (cicd deploy)", () => {
  test("resolveD1ReadinessConfig combines top-level/environment config with JIVE_CLOUDFLARE_D1_READINESS_IDS", async () => {
    const resolved = await Effect.runPromise(
      resolveD1ReadinessConfig({
        cloudflare: {
          ...DEFAULT_CLOUDFLARE_CONFIG,
          d1DatabaseId: Option.some(VALID_D1_ID),
          d1ReadinessTimeoutMs: Option.some(30_000),
          d1ReadinessIntervalMs: Option.some(1_500),
        },
        environment: "Production",
        env: {
          [JIVE_CLOUDFLARE_D1_READINESS_IDS_ENV]: `${VALID_D1_ID},db-extra`,
        },
      }),
    );
    expect(resolved).toEqual({
      databaseIds: [VALID_D1_ID, "db-extra"],
      timeoutMs: 30_000,
      intervalMs: 1_500,
    });
  });

  test("runs alchemy deploy locally with env credentials outside CI (skips D1 polling)", async () => {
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
        d1DatabaseId: Option.some(VALID_D1_ID),
        environments: Option.some({
          Production: {
            ...DEFAULT_CLOUDFLARE_ENVIRONMENT_CONFIG,
            stage: Option.some("prod"),
            adopt: Option.some(true),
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
          },
          fetchFn: unusedFetch,
          sleep: noopSleep,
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
        maybeConnectionId: Option.none(),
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
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses static CLOUDFLARE_API_TOKEN in CI before spawning alchemy deploy", async () => {
    const dir = makeFixtureBackendDir();
    try {
      const fakeOs = makeFakeOSPlatform(dir, () => ({
        exitCode: 0,
        stdout: "Should not run",
        stderr: "",
      }));
      const layer = Layer.mergeAll(BunFileSystem.layer, fakeOs.layer);

      const err = await Effect.runPromise(
        Effect.flip(
          deployBackend({
            rootDir: dir,
            packageName: "jive-edge",
            cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
            environment: "Production",
            context: PIPELINE_CONTEXT,
            env: {
              GITHUB_ACTIONS: "true",
              CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
              CLOUDFLARE_API_TOKEN: "static-ci-secret",
            },
            fetchFn: unusedFetch,
            sleep: noopSleep,
            now: () => 1_000,
            maskSecret: () => {},
          }).pipe(Effect.provide(layer)),
        ),
      );

      expect(err).toContain("retired and not permitted in CI");
      expect(fakeOs.calls).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("exchanges org CI session, resolves bound connection without hardcoded connection ID, polls D1 (401 -> 403 -> 200), strips OIDC env, and invokes alchemy deploy", async () => {
    const dir = makeFixtureBackendDir();
    try {
      const timeline: Array<string> = [];
      let d1Attempts = 0;
      let currentTime = 5_000;
      const issuePayloads: Array<unknown> = [];
      const masked: Array<string> = [];

      const fakeOs = makeFakeOSPlatform(dir, () => {
        timeline.push("alchemy-deploy");
        return {
          exitCode: 0,
          stdout: "Deployed",
          stderr: "",
        };
      });
      const layer = Layer.mergeAll(BunFileSystem.layer, fakeOs.layer);

      const mockFetch: HttpFetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("https://oidc.github.invalid/token")) return Response.json({ value: "oidc-jwt" });
        if (url === "https://api.jive.sh/api/query") {
          return Response.json({
            status: "success",
            value: "https://jive-sh.convex.cloud",
          });
        }
        if (url === "https://jive-sh.convex.site/ci/session") {
          timeline.push("ci-session");
          return Response.json({
            status: "authenticated",
            sessionToken: VALID_CI_SESSION_TOKEN,
            expiresAt: 60_000,
            kind: "job",
            holder: "repository:421",
          });
        }
        if (url === "https://jive-sh.convex.cloud/api/query") {
          timeline.push("connectors-discover");
          return Response.json(makeDiscoveredCatalogEnvelope());
        }
        if (url === "https://jive-sh.convex.cloud/api/action") {
          timeline.push("connectors-issue");
          const maybeBody = Option.fromNullishOr(init.body);
          if (Option.isSome(maybeBody) && typeof maybeBody.value === "string") {
            issuePayloads.push(JSON.parse(maybeBody.value));
          }
          return Response.json({
            status: "success",
            value: {
              status: "issued",
              expiresAt: 60_000,
              variables: {
                CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
                CLOUDFLARE_API_TOKEN: "session-cf-token",
              },
            },
          });
        }
        if (url === `https://api.cloudflare.com/client/v4/accounts/${VALID_ACCOUNT_ID}/d1/database/${VALID_D1_ID}/query`) {
          d1Attempts += 1;
          timeline.push(`d1-poll-${d1Attempts}`);
          if (d1Attempts === 1) {
            return new Response("Authentication error 10000", { status: 401 });
          }
          if (d1Attempts === 2) {
            return new Response("Authentication error 10000", { status: 403 });
          }
          return Response.json({ success: true });
        }
        return new Response(`unexpected ${url}`, { status: 500 });
      };

      const result = await Effect.runPromise(
        deployBackend({
          rootDir: dir,
          packageName: "@jive-sh/skill-sync-service",
          cloudflare: {
            ...DEFAULT_CLOUDFLARE_CONFIG,
            deploymentName: Option.some("jive-skill-sync"),
            d1ReadinessDatabaseIds: Option.some([VALID_D1_ID]),
            d1ReadinessTimeoutMs: Option.some(10_000),
            d1ReadinessIntervalMs: Option.some(1_000),
          },
          environment: "Production",
          context: PIPELINE_CONTEXT,
          env: {
            GITHUB_ACTIONS: "true",
            GITHUB_REPOSITORY_ID: "421",
            ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.invalid/token",
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "actions-bearer",
          },
          fetchFn: mockFetch,
          sleep: async (ms) => {
            currentTime += ms;
          },
          now: () => currentTime,
          maskSecret: (secret) => {
            masked.push(secret);
          },
        }).pipe(Effect.provide(layer)),
      );

      expect(result.credentialsSource).toBe("jive-ci-session");
      expect(result.maybeConnectionId).toEqual(Option.some(BOUND_CONNECTION_ID));
      expect(result.stage).toBe("production");
      expect(masked).toEqual(["session-cf-token"]);
      expect(fakeOs.calls).toHaveLength(1);
      const maybeCall = Option.fromUndefinedOr(fakeOs.calls[0]);
      expect(Option.isSome(maybeCall)).toBe(true);
      if (Option.isSome(maybeCall) && Option.isSome(maybeCall.value.maybeEnv)) {
        expect(Record.get(maybeCall.value.maybeEnv.value, "ACTIONS_ID_TOKEN_REQUEST_URL")).toEqual(Option.none());
        expect(Record.get(maybeCall.value.maybeEnv.value, "ACTIONS_ID_TOKEN_REQUEST_TOKEN")).toEqual(Option.none());
        expect(Record.get(maybeCall.value.maybeEnv.value, "CLOUDFLARE_API_TOKEN")).toEqual(Option.some("session-cf-token"));
        expect(Record.get(maybeCall.value.maybeEnv.value, "CLOUDFLARE_ACCOUNT_ID")).toEqual(Option.some(VALID_ACCOUNT_ID));
      }

      expect(timeline).toEqual(["ci-session", "connectors-discover", "connectors-issue", "d1-poll-1", "d1-poll-2", "d1-poll-3", "alchemy-deploy"]);
      expect(issuePayloads).toEqual([
        {
          path: "connectors:issue",
          args: {
            connection: BOUND_CONNECTION_ID,
            grant: {
              resourceType: "deployment",
              instance: "jive-skill-sync",
              permission: "deploy",
            },
            sessionToken: VALID_CI_SESSION_TOKEN,
          },
          format: "convex_encoded_json",
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("aborts before spawning alchemy deploy when D1 token readiness times out", async () => {
    const dir = makeFixtureBackendDir();
    try {
      let currentTime = 0;
      const fakeOs = makeFakeOSPlatform(dir, () => ({
        exitCode: 0,
        stdout: "Should not run",
        stderr: "",
      }));
      const layer = Layer.mergeAll(BunFileSystem.layer, fakeOs.layer);

      const mockFetch: HttpFetch = async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("https://oidc.github.invalid/token")) return Response.json({ value: "oidc-jwt" });
        if (url === "https://jive-sh.convex.site/ci/session") {
          return Response.json({
            status: "authenticated",
            sessionToken: VALID_CI_SESSION_TOKEN,
            expiresAt: 60_000,
            kind: "job",
            holder: "repository:421",
          });
        }
        if (url === "https://jive-sh.convex.cloud/api/query") return Response.json(makeDiscoveredCatalogEnvelope());
        if (url === "https://jive-sh.convex.cloud/api/action") {
          return Response.json({
            status: "success",
            value: {
              status: "issued",
              expiresAt: 60_000,
              variables: {
                CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
                CLOUDFLARE_API_TOKEN: "session-cf-token",
              },
            },
          });
        }
        if (url.includes("/d1/database/")) {
          return new Response("Authentication error 10000", { status: 403 });
        }
        return new Response("unexpected", { status: 500 });
      };

      const err = await Effect.runPromise(
        Effect.flip(
          deployBackend({
            rootDir: dir,
            packageName: "@jive-sh/skill-sync-service",
            cloudflare: {
              ...DEFAULT_CLOUDFLARE_CONFIG,
              d1ReadinessTimeoutMs: Option.some(4_000),
              d1ReadinessIntervalMs: Option.some(2_000),
            },
            environment: "Production",
            context: PIPELINE_CONTEXT,
            env: {
              GITHUB_ACTIONS: "true",
              GITHUB_REPOSITORY_ID: "421",
              JIVE_ORGANIZATION_HTTP_URL: "https://jive-sh.convex.site",
              ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.invalid/token",
              ACTIONS_ID_TOKEN_REQUEST_TOKEN: "actions-bearer",
              [JIVE_CLOUDFLARE_D1_READINESS_IDS_ENV]: VALID_D1_ID,
            },
            fetchFn: mockFetch,
            sleep: async (ms) => {
              currentTime += ms;
            },
            now: () => currentTime,
            maskSecret: () => {},
          }).pipe(Effect.provide(layer)),
        ),
      );

      expect(err).toContain("never became usable for D1");
      expect(err).toContain("HTTP 403");
      expect(fakeOs.calls).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("maskSecretCommand & DEFAULT_DEPLOY_RUNTIME.maskSecret", () => {
  test("formats single-line secrets as a GitHub Actions mask command", () => {
    expect(maskSecretCommand("cf_token-123")).toBe("::add-mask::cf_token-123");
  });

  test("escapes CR, LF, CRLF, and percent characters without double-escaping", () => {
    expect(maskSecretCommand("first line\nsecond line\n")).toBe("::add-mask::first line%0Asecond line%0A");
    expect(maskSecretCommand("first\r\nsecond")).toBe("::add-mask::first%0D%0Asecond");
    expect(maskSecretCommand("first\rsecond")).toBe("::add-mask::first%0Dsecond");
    expect(maskSecretCommand("100%0A%0D%25")).toBe("::add-mask::100%250A%250D%2525");
    expect(maskSecretCommand("50%\n100%")).toBe("::add-mask::50%25%0A100%25");
  });

  test("keeps embedded workflow command injection attempts on one escaped line", () => {
    const lfInjected = maskSecretCommand("secret\n::error::injected");
    expect(lfInjected).toBe("::add-mask::secret%0A::error::injected");
    expect(lfInjected).not.toMatch(/[\r\n]/);

    const crlfInjected = maskSecretCommand("secret%25\r\n::error::injected\r::warning::second");
    expect(crlfInjected).toBe("::add-mask::secret%2525%0D%0A::error::injected%0D::warning::second");
    expect(crlfInjected).not.toMatch(/[\r\n]/);
  });

  test("DEFAULT_DEPLOY_RUNTIME.maskSecret writes escaped ::add-mask:: only when GITHUB_ACTIONS is true", () => {
    const maybePreviousGithubActions = Option.fromUndefinedOr(process.env["GITHUB_ACTIONS"]);
    const written: Array<string> = [];
    const writeSpy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      delete process.env["GITHUB_ACTIONS"];
      DEFAULT_DEPLOY_RUNTIME.maskSecret("secret\n::error::injected");
      expect(written).toEqual([]);

      process.env["GITHUB_ACTIONS"] = "false";
      DEFAULT_DEPLOY_RUNTIME.maskSecret("secret\n::error::injected");
      expect(written).toEqual([]);

      process.env["GITHUB_ACTIONS"] = "true";
      DEFAULT_DEPLOY_RUNTIME.maskSecret("secret%25\r\n::error::injected\r::warning::second");
      expect(written).toEqual(["::add-mask::secret%2525%0D%0A::error::injected%0D::warning::second\n"]);
    } finally {
      writeSpy.mockRestore();
      if (Option.isSome(maybePreviousGithubActions)) {
        process.env["GITHUB_ACTIONS"] = maybePreviousGithubActions.value;
      } else {
        delete process.env["GITHUB_ACTIONS"];
      }
    }
  });
});
