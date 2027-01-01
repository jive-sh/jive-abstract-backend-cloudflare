import { Array as Arr, Effect, FileSystem, Formatter, type Layer, Option, Record, Schema, pipe } from "effect";
import { OSPlatform, type OSPlatformImpl, SPAWN_PROCESS_DEFAULTS, type PipelineContext, type ProcessResult } from "jive-abstract-library";
import { resolve } from "node:path";
import {
  buildAlchemyDeployEnv,
  hasEnvironmentCloudflareCredentials,
  parseD1ReadinessDatabaseIdsEnv,
  resolveCloudflareCredentials,
  waitForD1Access,
  type CloudflareCredentials,
  type HttpFetch,
} from "./credentials";
import {
  DEFAULT_D1_READINESS_INTERVAL_MS,
  DEFAULT_D1_READINESS_TIMEOUT_MS,
  DEFAULT_DIST_DIR,
  DEFAULT_STACK_ENTRYPOINT,
  JIVE_ALCHEMY_OFFLINE_STATE_ENV,
  type CloudflareConfig,
} from "./manifest";
import { resolveDeployStage } from "./plans";
import { auditBackendSecrets, formatPlaintextSecretFindings } from "./secrets-audit";
import { discoverAndValidateWorkers, validateStackEntrypoint, type ValidatedStackEntrypoint, type ValidatedWorker } from "./workers";

type OSPlatformService = Layer.Success<typeof OSPlatformImpl.Layer>;

const QUOTED_STDERR_LIMIT = 2000;

/** Filename of the build manifest written into `dist/` by `buildBackend` and verified by `verifyBuildArtifacts`. */
export const BUILD_MANIFEST_FILE = "alchemy-build.json";

const BuildManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  packageName: Schema.NonEmptyString,
  stackEntrypoint: Schema.NonEmptyString,
  stage: Schema.NonEmptyString,
  mode: Schema.Literals(["live-plan", "offline-plan"]),
  workers: Schema.Array(
    Schema.Struct({
      name: Schema.NonEmptyString,
      logicalId: Schema.NonEmptyString,
      relativePath: Schema.NonEmptyString,
      exportKind: Schema.Literals(["default", "named-alchemy-worker"]),
    }),
  ),
});

/** Build manifest written to `dist/alchemy-build.json` by `buildBackend`. */
export type BuildManifest = typeof BuildManifestSchema.Type;

/** Result of `auditBackend`. */
export interface AuditBackendResult {
  readonly stackEntrypoint: ValidatedStackEntrypoint;
  readonly workers: ReadonlyArray<ValidatedWorker>;
}

/** Inputs to `buildBackend`. */
export interface BuildBackendInput {
  readonly rootDir: string;
  readonly packageName: string;
  readonly cloudflare: CloudflareConfig;
  readonly env: Readonly<Record<string, string>>;
}

/** Result of `buildBackend`. */
export interface BuildBackendResult {
  readonly stackEntrypoint: ValidatedStackEntrypoint;
  readonly workers: ReadonlyArray<ValidatedWorker>;
  readonly outDir: string;
  readonly manifestPath: string;
  readonly mode: BuildManifest["mode"];
}

/** Inputs to `verifyBuildArtifacts`. */
export interface VerifyBuildArtifactsInput {
  readonly rootDir: string;
  readonly cloudflare: CloudflareConfig;
}

/** Result of `verifyBuildArtifacts`. */
export interface VerifyBuildArtifactsResult {
  readonly distDir: string;
  readonly manifestPath: string;
  readonly manifest: BuildManifest;
  readonly fileCount: number;
}

/** Resolved D1 OIDC token-readiness polling configuration. */
export interface ResolvedD1ReadinessConfig {
  readonly databaseIds: ReadonlyArray<string>;
  readonly timeoutMs: number;
  readonly intervalMs: number;
}

/** Inputs to `deployBackend`. */
export interface DeployBackendInput {
  readonly rootDir: string;
  readonly packageName: string;
  readonly cloudflare: CloudflareConfig;
  readonly environment: string;
  readonly context: PipelineContext;
  readonly env: Readonly<Record<string, string>>;
  readonly fetchFn: HttpFetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly maskSecret: (secret: string) => void;
}

/** Result of `deployBackend`. */
export interface DeployBackendResult {
  readonly packageName: string;
  readonly stackEntrypoint: string;
  readonly environment: string;
  readonly stage: string;
  readonly credentialsSource: CloudflareCredentials["source"];
  readonly maybeConnectionId: Option.Option<string>;
  readonly workerCount: number;
}

const defaultFetch: HttpFetch = (input, init) => fetch(input, init);
const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolveTimer) => {
    setTimeout(resolveTimer, ms);
  });

const OFFLINE_VERIFY_SCRIPT = [
  'import * as Alchemist from "alchemy/Alchemist";',
  'import { Effect } from "effect";',
  "const entrypoint = process.argv[1];",
  "const stage = process.argv[2];",
  "if (!entrypoint || !stage) { console.error('Missing entrypoint or stage argument'); process.exit(1); }",
  "const program = Effect.gen(function* () {",
  "  const stack = yield* Alchemist.importStack(entrypoint);",
  '  const plan = yield* Alchemist.plan({ stack, operation: "deploy", stage, dev: true });',
  "  console.log(JSON.stringify({ stackName: stack.stackName, summary: plan.summary, resourceCount: plan.resources.length }));",
  "}).pipe(Effect.scoped, Effect.provide(Alchemist.layer()));",
  "await Effect.runPromise(program);",
].join("\n");

function formatProcessFailure(label: string, result: ProcessResult): string {
  const stderr = result.stderr.trim();
  const stdout = result.stdout.trim();
  const detail = stderr.length > 0 ? stderr : stdout;
  if (detail.length === 0) return `${label} exited with code ${result.exitCode}`;
  const trimmed = detail.length > QUOTED_STDERR_LIMIT ? `…${detail.slice(-QUOTED_STDERR_LIMIT)}` : detail;
  return `${label} exited with code ${result.exitCode}:\n${trimmed}`;
}

/**
 * Resolves D1 readiness database IDs and polling intervals from per-environment config, top-level `jive.cloudflare`
 * (`d1DatabaseId` / `d1ReadinessDatabaseIds`), and `JIVE_CLOUDFLARE_D1_READINESS_IDS`.
 */
export function resolveD1ReadinessConfig(input: {
  readonly cloudflare: CloudflareConfig;
  readonly environment: string;
  readonly env: Readonly<Record<string, string>>;
}): Effect.Effect<ResolvedD1ReadinessConfig, string> {
  return Effect.gen(function* () {
    const maybeEnvConfig = Option.flatMap(input.cloudflare.environments, (envs) => Record.get(envs, input.environment));
    const envIdsFromSingle = Option.match(
      Option.flatMap(maybeEnvConfig, (cfg) => cfg.d1DatabaseId),
      { onNone: (): ReadonlyArray<string> => [], onSome: (id) => [id] },
    );
    const envIdsFromList = Option.getOrElse(
      Option.flatMap(maybeEnvConfig, (cfg) => cfg.d1ReadinessDatabaseIds),
      (): ReadonlyArray<string> => [],
    );
    const envConfiguredIds = [...envIdsFromSingle, ...envIdsFromList];

    const topIdsFromSingle = Option.match(input.cloudflare.d1DatabaseId, {
      onNone: (): ReadonlyArray<string> => [],
      onSome: (id) => [id],
    });
    const topIdsFromList = Option.getOrElse(input.cloudflare.d1ReadinessDatabaseIds, (): ReadonlyArray<string> => []);
    const configDatabaseIds = envConfiguredIds.length > 0 ? envConfiguredIds : [...topIdsFromSingle, ...topIdsFromList];

    const envVarDatabaseIds = yield* parseD1ReadinessDatabaseIdsEnv(input.env);
    const databaseIds = Arr.dedupe([...configDatabaseIds, ...envVarDatabaseIds]);

    const timeoutMs = Option.getOrElse(
      Option.orElse(
        Option.flatMap(maybeEnvConfig, (cfg) => cfg.d1ReadinessTimeoutMs),
        () => input.cloudflare.d1ReadinessTimeoutMs,
      ),
      () => DEFAULT_D1_READINESS_TIMEOUT_MS,
    );
    const intervalMs = Option.getOrElse(
      Option.orElse(
        Option.flatMap(maybeEnvConfig, (cfg) => cfg.d1ReadinessIntervalMs),
        () => input.cloudflare.d1ReadinessIntervalMs,
      ),
      () => DEFAULT_D1_READINESS_INTERVAL_MS,
    );

    return {
      databaseIds,
      timeoutMs,
      intervalMs,
    };
  });
}

/**
 * Resolves the Alchemy CLI command to run under Bun (`bun ./node_modules/alchemy/bin/alchemy.js ...` when installed locally,
 * otherwise `bun x alchemy ...`). Running under Bun ensures Alchemy uses `@effect/platform-bun` seamlessly.
 */
export function resolveAlchemyCommand(
  rootDir: string,
  alchemyArgs: ReadonlyArray<string>,
): Effect.Effect<{ readonly command: string; readonly args: ReadonlyArray<string> }, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const localAlchemyEntry = resolve(rootDir, "node_modules", "alchemy", "bin", "alchemy.js");
    const hasLocal = yield* pipe(
      fs.exists(localAlchemyEntry),
      Effect.mapError((e) => `Cannot check ${localAlchemyEntry}: ${e.message}`),
    );
    if (hasLocal) {
      return { command: "bun", args: [localAlchemyEntry, ...alchemyArgs] };
    }
    return { command: "bun", args: ["x", "alchemy", ...alchemyArgs] };
  });
}

function stackConfigArgs(stackRelPath: string): ReadonlyArray<string> {
  return stackRelPath === DEFAULT_STACK_ENTRYPOINT ? [] : ["--config", stackRelPath];
}

/**
 * Validates the Alchemy stack entrypoint (`alchemy.run.ts`), discovers & validates all Worker entrypoints
 * under `src/workers/*.ts`, and audits `alchemy.run.ts` + `src/workers/*.ts` for hardcoded plaintext secrets.
 */
export function auditBackend(rootDir: string, cloudflare: CloudflareConfig): Effect.Effect<AuditBackendResult, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const stackEntrypoint = yield* validateStackEntrypoint(rootDir, cloudflare.stackEntrypoint);
    const workers = yield* discoverAndValidateWorkers(rootDir, cloudflare.workersDir);
    const filesToAudit = [
      {
        relativePath: stackEntrypoint.relativePath,
        absolutePath: stackEntrypoint.absolutePath,
      },
      ...workers.map((worker) => ({
        relativePath: worker.relativePath,
        absolutePath: worker.absolutePath,
      })),
    ];
    const findings = yield* auditBackendSecrets(filesToAudit);
    if (findings.length > 0) {
      return yield* Effect.fail(formatPlaintextSecretFindings(findings));
    }
    return { stackEntrypoint, workers };
  });
}

/**
 * Validates `alchemy.run.ts` and `src/workers/*.ts`, runs Alchemy verification/plan via `OSPlatform`
 * (live `alchemy plan --no-input` when Cloudflare credentials are available, or offline Alchemy stack evaluation
 * & local plan with `JIVE_ALCHEMY_OFFLINE_STATE=1` when running credential-free in CI), and writes `dist/alchemy-build.json`.
 */
export function buildBackend(input: BuildBackendInput): Effect.Effect<BuildBackendResult, string, FileSystem.FileSystem | OSPlatformService> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const osPlatform = yield* OSPlatform;
    const stackEntrypoint = yield* validateStackEntrypoint(input.rootDir, input.cloudflare.stackEntrypoint);
    const workers = yield* discoverAndValidateWorkers(input.rootDir, input.cloudflare.workersDir);
    const distDirName = Option.getOrElse(input.cloudflare.distDir, () => DEFAULT_DIST_DIR);
    const outDir = resolve(input.rootDir, distDirName);
    const stage = Option.getOrElse(input.cloudflare.stage, () => "ci");

    const hasLiveCreds = hasEnvironmentCloudflareCredentials(input.env);
    const mode: BuildManifest["mode"] = hasLiveCreds ? "live-plan" : "offline-plan";

    if (hasLiveCreds) {
      const planArgs = ["plan", "--no-input", "--stage", stage, ...stackConfigArgs(stackEntrypoint.relativePath)];
      const { command, args } = yield* resolveAlchemyCommand(input.rootDir, planArgs);
      yield* Effect.log(`Running live Alchemy plan for ${input.packageName} (${workers.length} worker(s), stage: ${stage})`);
      const result = yield* osPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command,
        args,
        maybeCwd: Option.some(input.rootDir),
        maybeEnv: Option.some({ ...input.env, CI: "true" }),
      });
      if (result.exitCode !== 0) {
        return yield* Effect.fail(formatProcessFailure("alchemy plan", result));
      }
    } else {
      yield* Effect.log(
        `Verifying Alchemy stack ${stackEntrypoint.relativePath} offline for ${input.packageName} (${workers.length} worker(s), stage: ${stage})`,
      );
      const result = yield* osPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command: "bun",
        args: ["-e", OFFLINE_VERIFY_SCRIPT, stackEntrypoint.relativePath, stage],
        maybeCwd: Option.some(input.rootDir),
        maybeEnv: Option.some({
          ...input.env,
          CI: "true",
          [JIVE_ALCHEMY_OFFLINE_STATE_ENV]: "1",
        }),
      });
      if (result.exitCode !== 0) {
        return yield* Effect.fail(formatProcessFailure("alchemy offline plan", result));
      }
    }

    const manifest: BuildManifest = {
      schemaVersion: 1,
      packageName: input.packageName,
      stackEntrypoint: stackEntrypoint.relativePath,
      stage,
      mode,
      workers: workers.map((worker) => ({
        name: worker.name,
        logicalId: worker.logicalId,
        relativePath: worker.relativePath,
        exportKind: worker.exportKind,
      })),
    };

    yield* pipe(
      fs.makeDirectory(outDir, { recursive: true }),
      Effect.mapError((e) => `Cannot create build output directory ${outDir}: ${e.message}`),
    );
    const manifestPath = resolve(outDir, BUILD_MANIFEST_FILE);
    yield* pipe(
      fs.writeFileString(manifestPath, `${Formatter.formatJson(manifest, { space: 2 })}\n`),
      Effect.mapError((e) => `Cannot write ${manifestPath}: ${e.message}`),
    );

    return {
      stackEntrypoint,
      workers,
      outDir,
      manifestPath,
      mode,
    };
  });
}

function countFilesRecursive(dir: string): Effect.Effect<number, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* pipe(
      fs.readDirectory(dir),
      Effect.mapError((e) => `Cannot read ${dir}: ${e.message}`),
    );
    let count = 0;
    for (const entry of entries) {
      const child = resolve(dir, entry);
      const stat = yield* pipe(
        fs.stat(child),
        Effect.mapError((e) => `Cannot stat ${child}: ${e.message}`),
      );
      if (stat.type === "Directory") {
        count += yield* countFilesRecursive(child);
      } else if (stat.type === "File") {
        count += 1;
      }
    }
    return count;
  });
}

/** Verifies that `dist/` exists, is non-empty, and contains a valid `alchemy-build.json` manifest. */
export function verifyBuildArtifacts(input: VerifyBuildArtifactsInput): Effect.Effect<VerifyBuildArtifactsResult, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const distName = Option.getOrElse(input.cloudflare.distDir, () => DEFAULT_DIST_DIR);
    const distDir = resolve(input.rootDir, distName);
    const exists = yield* pipe(
      fs.exists(distDir),
      Effect.mapError((e) => `Cannot check ${distDir}: ${e.message}`),
    );
    if (!exists) {
      return yield* Effect.fail(`Build output directory "${distName}" is missing at ${distDir}; run build before upload-artifacts.`);
    }
    const stat = yield* pipe(
      fs.stat(distDir),
      Effect.mapError((e) => `Cannot stat ${distDir}: ${e.message}`),
    );
    if (stat.type !== "Directory") {
      return yield* Effect.fail(`Expected "${distName}" at ${distDir} to be a directory, found ${stat.type}.`);
    }

    const manifestPath = resolve(distDir, BUILD_MANIFEST_FILE);
    const manifestText = yield* pipe(
      fs.readFileString(manifestPath),
      Effect.mapError((e) => `Build manifest "${distName}/${BUILD_MANIFEST_FILE}" is missing or unreadable: ${e.message}`),
    );
    const parsedJson = yield* pipe(
      Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(manifestText),
      Effect.mapError((e) => `Build manifest "${distName}/${BUILD_MANIFEST_FILE}" is not valid JSON: ${e.message}`),
    );
    const manifest = yield* pipe(
      Schema.decodeUnknownEffect(BuildManifestSchema)(parsedJson),
      Effect.mapError((e) => `Build manifest "${distName}/${BUILD_MANIFEST_FILE}" failed validation: ${e.message}`),
    );

    const fileCount = yield* countFilesRecursive(distDir);
    if (fileCount === 0) {
      return yield* Effect.fail(`Build output directory "${distName}" at ${distDir} is empty.`);
    }

    return { distDir, manifestPath, manifest, fileCount };
  });
}

/**
 * Full Alchemy Cloudflare deployment orchestration:
 * 1. Audits `alchemy.run.ts`, `src/workers/*.ts`, and secret hygiene.
 * 2. Resolves target Alchemy stage and per-environment overrides (`adopt`, `force`, `deploymentName`, D1 readiness).
 * 3. Resolves Cloudflare credentials through organization CI sessions (`POST /ci/session` -> `connectors:discover` ->
 *    `connectors:issue`) in CI, or local `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` outside CI.
 * 4. If using freshly minted organization CI session credentials and D1 readiness database IDs are configured, polls
 *    Cloudflare D1 (`SELECT 1`) until HTTP 200 (retrying transient HTTP 401/403 propagation delays).
 * 5. Strips GitHub Actions OIDC request variables and runs `alchemy deploy --yes --no-input --stage <stage>` under Bun
 *    via `OSPlatform`.
 */
export function deployBackend(input: DeployBackendInput): Effect.Effect<DeployBackendResult, string, FileSystem.FileSystem | OSPlatformService> {
  return Effect.gen(function* () {
    const osPlatform = yield* OSPlatform;
    const audited = yield* auditBackend(input.rootDir, input.cloudflare);

    const maybeEnvConfig = Option.flatMap(input.cloudflare.environments, (envs) => Record.get(envs, input.environment));
    const maybeLegacyConnection = Option.orElse(
      Option.flatMap(maybeEnvConfig, (cfg) => cfg.connection),
      () => input.cloudflare.connection,
    );
    if (Option.isSome(maybeLegacyConnection)) {
      yield* Effect.logWarning(
        `jive.cloudflare.connection ("${maybeLegacyConnection.value}") is deprecated and ignored: cicd deploy resolves the repository's bound backend-host.deployment connection through organization CI sessions. Remove "connection" from package.json.`,
      );
    }
    const maybeDeploymentName = Option.orElse(
      Option.flatMap(maybeEnvConfig, (cfg) => cfg.deploymentName),
      () => input.cloudflare.deploymentName,
    );
    const adopt = Option.getOrElse(
      Option.flatMap(maybeEnvConfig, (cfg) => cfg.adopt),
      () => false,
    );
    const force = Option.getOrElse(
      Option.flatMap(maybeEnvConfig, (cfg) => cfg.force),
      () => false,
    );

    const organization = Option.getOrElse(input.cloudflare.organization, () => input.context.repository.owner);
    const stage = resolveDeployStage({
      cloudflare: input.cloudflare,
      environment: input.environment,
    });
    const d1Readiness = yield* resolveD1ReadinessConfig({
      cloudflare: input.cloudflare,
      environment: input.environment,
      env: input.env,
    });

    const credentials = yield* resolveCloudflareCredentials({
      organization,
      stackName: input.packageName,
      maybeDeploymentName,
      environment: input.env,
      fetchFn: input.fetchFn,
      now: input.now,
    });
    input.maskSecret(credentials.apiToken);

    if (credentials.source === "jive-ci-session") {
      for (const databaseId of d1Readiness.databaseIds) {
        yield* waitForD1Access({
          accountId: credentials.accountId,
          apiToken: credentials.apiToken,
          databaseId,
          timeoutMs: d1Readiness.timeoutMs,
          intervalMs: d1Readiness.intervalMs,
          fetchFn: input.fetchFn,
          sleep: input.sleep,
          now: input.now,
        });
      }
    }

    const childEnv = buildAlchemyDeployEnv(input.env, credentials, stage);
    const deployArgs = [
      "deploy",
      "--yes",
      "--no-input",
      "--stage",
      stage,
      ...stackConfigArgs(audited.stackEntrypoint.relativePath),
      ...(adopt ? ["--adopt"] : []),
      ...(force ? ["--force"] : []),
    ];
    const deployCmd = yield* resolveAlchemyCommand(input.rootDir, deployArgs);

    yield* Effect.log(
      `Deploying Cloudflare backend "${input.packageName}" via Alchemy to ${input.environment} (stage: ${stage}, ${audited.workers.length} worker(s))`,
    );
    const deployResult = yield* osPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: deployCmd.command,
      args: deployCmd.args,
      maybeCwd: Option.some(input.rootDir),
      maybeEnv: Option.some(childEnv),
    });
    if (deployResult.exitCode !== 0) {
      return yield* Effect.fail(formatProcessFailure("alchemy deploy", deployResult));
    }

    return {
      packageName: input.packageName,
      stackEntrypoint: audited.stackEntrypoint.relativePath,
      environment: input.environment,
      stage,
      credentialsSource: credentials.source,
      maybeConnectionId: credentials.maybeConnectionId,
      workerCount: audited.workers.length,
    };
  });
}

/**
 * Formats a GitHub Actions `::add-mask::` workflow command for `value`. A command ends with its line, so `%`, `\r`, and
 * `\n` are escaped the same way GitHub's toolkit and `jive-sh/jive`'s `setup-secrets` action do; otherwise a line break
 * would leak subsequent lines to the job log or inject another workflow command.
 */
export function maskSecretCommand(value: string): string {
  return `::add-mask::${value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`;
}

/** Default runtime dependencies for `deployBackend` when invoked from the CLI. */
export const DEFAULT_DEPLOY_RUNTIME = {
  fetchFn: defaultFetch,
  sleep: defaultSleep,
  now: () => Date.now(),
  maskSecret: (secret: string) => {
    if (Option.contains(Option.fromUndefinedOr(process.env["GITHUB_ACTIONS"]), "true")) {
      process.stdout.write(`${maskSecretCommand(secret)}\n`);
    }
  },
} as const;
