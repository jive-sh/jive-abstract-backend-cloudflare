import { Effect, FileSystem, type Layer, Option, Record, pipe } from "effect";
import { OSPlatform, type OSPlatformImpl, SPAWN_PROCESS_DEFAULTS, type PipelineContext, type ProcessResult } from "jive-abstract-library";
import { resolve } from "node:path";
import { buildWranglerDeployEnv, resolveCloudflareCredentials, waitForD1Access, type CloudflareCredentials, type HttpFetch } from "./credentials";
import { planD1Migrations, type D1MigrationStep } from "./d1-migrations";
import { DEFAULT_DIST_DIR, type CloudflareConfig } from "./manifest";
import { findPlaintextSecrets, formatPlaintextSecretFindings, loadWranglerConfig, type LoadedWranglerConfig } from "./wrangler";

type OSPlatformService = Layer.Success<typeof OSPlatformImpl.Layer>;

const QUOTED_STDERR_LIMIT = 2000;
const DEFAULT_D1_WAIT_TIMEOUT_MS = 60_000;
const DEFAULT_D1_WAIT_INTERVAL_MS = 2_000;

/** Inputs to `buildWorker`. */
export interface BuildWorkerInput {
  readonly rootDir: string;
  readonly cloudflare: CloudflareConfig;
}

/** Result of `buildWorker`. */
export interface BuildWorkerResult {
  readonly loaded: LoadedWranglerConfig;
  readonly outDir: string;
}

/** Inputs to `verifyDistArtifacts`. */
export interface VerifyDistArtifactsInput {
  readonly rootDir: string;
  readonly cloudflare: CloudflareConfig;
}

/** Result of `verifyDistArtifacts`. */
export interface VerifyDistArtifactsResult {
  readonly distDir: string;
  readonly fileCount: number;
}

/** Inputs to `deployWorker`. */
export interface DeployWorkerInput {
  readonly rootDir: string;
  readonly cloudflare: CloudflareConfig;
  readonly environment: string;
  readonly context: PipelineContext;
  readonly env: Readonly<Record<string, string>>;
  readonly fetchFn: HttpFetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly maskSecret: (secret: string) => void;
}

/** Result of `deployWorker`. */
export interface DeployWorkerResult {
  readonly workerName: string;
  readonly environment: string;
  readonly maybeWranglerEnv: Option.Option<string>;
  readonly credentialsSource: CloudflareCredentials["source"];
  readonly appliedMigrations: ReadonlyArray<D1MigrationStep>;
}

const defaultFetch: HttpFetch = (input, init) => fetch(input, init);
const defaultSleep = (ms: number): Promise<void> => Bun.sleep(ms);

function formatProcessFailure(label: string, result: ProcessResult): string {
  const stderr = result.stderr.trim();
  const stdout = result.stdout.trim();
  const detail = stderr.length > 0 ? stderr : stdout;
  if (detail.length === 0) return `${label} exited with code ${result.exitCode}`;
  const trimmed = detail.length > QUOTED_STDERR_LIMIT ? `…${detail.slice(-QUOTED_STDERR_LIMIT)}` : detail;
  return `${label} exited with code ${result.exitCode}:\n${trimmed}`;
}

function resolveWranglerCommand(
  rootDir: string,
  wranglerArgs: ReadonlyArray<string>,
): Effect.Effect<{ readonly command: string; readonly args: ReadonlyArray<string> }, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const localWrangler = resolve(rootDir, "node_modules", ".bin", "wrangler");
    const hasLocal = yield* pipe(
      fs.exists(localWrangler),
      Effect.mapError((e) => `Cannot check ${localWrangler}: ${e.message}`),
    );
    if (hasLocal) {
      return { command: localWrangler, args: wranglerArgs };
    }
    return { command: "bun", args: ["x", "wrangler", ...wranglerArgs] };
  });
}

function configPathArgs(cloudflare: CloudflareConfig): ReadonlyArray<string> {
  return Option.match(cloudflare.wranglerConfig, {
    onNone: (): ReadonlyArray<string> => [],
    onSome: (configPath): ReadonlyArray<string> => ["--config", configPath],
  });
}

/**
 * Validates the Wrangler configuration (`name`, `main`, `compatibility_date`, schema) and fails if any
 * plaintext secrets are present in `[vars]` / `"vars"` or `env.*.vars`.
 */
export function auditWranglerConfig(rootDir: string, cloudflare: CloudflareConfig): Effect.Effect<LoadedWranglerConfig, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const loaded = yield* loadWranglerConfig(rootDir, cloudflare.wranglerConfig);
    const findings = findPlaintextSecrets(loaded.config);
    if (findings.length > 0) {
      return yield* Effect.fail(formatPlaintextSecretFindings(findings, loaded.filePath));
    }
    return loaded;
  });
}

/**
 * Validates the Wrangler configuration and runs `wrangler deploy --dry-run --outdir <distDir>` via `OSPlatform`
 * to verify the Worker bundle builds cleanly without deploying.
 */
export function buildWorker(input: BuildWorkerInput): Effect.Effect<BuildWorkerResult, string, FileSystem.FileSystem | OSPlatformService> {
  return Effect.gen(function* () {
    const osPlatform = yield* OSPlatform;
    const loaded = yield* loadWranglerConfig(input.rootDir, input.cloudflare.wranglerConfig);
    const distDir = Option.getOrElse(input.cloudflare.distDir, () => DEFAULT_DIST_DIR);
    const wranglerArgs = ["deploy", "--dry-run", "--outdir", distDir, ...configPathArgs(input.cloudflare)];
    const { command, args } = yield* resolveWranglerCommand(input.rootDir, wranglerArgs);

    yield* Effect.log(`Dry-run building Worker "${loaded.config.name}" into ${distDir}/`);
    const result = yield* osPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command,
      args,
      maybeCwd: Option.some(input.rootDir),
    });

    if (result.exitCode !== 0) {
      return yield* Effect.fail(formatProcessFailure("wrangler deploy --dry-run", result));
    }

    return {
      loaded,
      outDir: resolve(input.rootDir, distDir),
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

/** Verifies that the built Worker bundle directory (`dist/` by default) exists and contains at least one file. */
export function verifyDistArtifacts(input: VerifyDistArtifactsInput): Effect.Effect<VerifyDistArtifactsResult, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const distName = Option.getOrElse(input.cloudflare.distDir, () => DEFAULT_DIST_DIR);
    const distDir = resolve(input.rootDir, distName);
    const exists = yield* pipe(
      fs.exists(distDir),
      Effect.mapError((e) => `Cannot check ${distDir}: ${e.message}`),
    );
    if (!exists) {
      return yield* Effect.fail(`Built Worker bundle directory "${distName}" is missing at ${distDir}; run build before upload-artifacts`);
    }
    const stat = yield* pipe(
      fs.stat(distDir),
      Effect.mapError((e) => `Cannot stat ${distDir}: ${e.message}`),
    );
    if (stat.type !== "Directory") {
      return yield* Effect.fail(`Expected "${distName}" at ${distDir} to be a directory, found ${stat.type}`);
    }
    const fileCount = yield* countFilesRecursive(distDir);
    if (fileCount === 0) {
      return yield* Effect.fail(`Built Worker bundle directory "${distName}" at ${distDir} is empty`);
    }
    return { distDir, fileCount };
  });
}

/**
 * Full Cloudflare Worker + D1 deployment orchestration:
 * 1. Validates Wrangler config and audits for plaintext secrets.
 * 2. Plans D1 migrations from `d1_databases` and `jive.cloudflare.d1Migrations`.
 * 3. Resolves Cloudflare credentials (environment variables or Jive OIDC).
 * 4. For freshly issued OIDC tokens with D1 migrations, waits for D1 API token propagation.
 * 5. Runs `wrangler d1 migrations apply <db> --remote` for each planned D1 migration step.
 * 6. Runs `wrangler deploy` (with `--env` when configured).
 */
export function deployWorker(input: DeployWorkerInput): Effect.Effect<DeployWorkerResult, string, FileSystem.FileSystem | OSPlatformService> {
  return Effect.gen(function* () {
    const osPlatform = yield* OSPlatform;
    const loaded = yield* auditWranglerConfig(input.rootDir, input.cloudflare);

    const maybeEnvConfig = Option.flatMap(input.cloudflare.environments, (envs) => Record.get(envs, input.environment));
    const maybeWranglerEnv = Option.flatMap(maybeEnvConfig, (cfg) => cfg.wranglerEnv);
    const maybeConnection = Option.orElse(
      Option.flatMap(maybeEnvConfig, (cfg) => cfg.connection),
      () => input.cloudflare.connection,
    );

    const organization = Option.getOrElse(input.cloudflare.organization, () => input.context.repository.owner);
    const workerName = Option.getOrElse(
      Option.flatMap(maybeWranglerEnv, (envName) =>
        Option.flatMap(loaded.config.env, (envs) => Option.flatMap(Record.get(envs, envName), (block) => block.name)),
      ),
      () => loaded.config.name,
    );

    const migrationSteps = yield* planD1Migrations({
      rootDir: input.rootDir,
      wrangler: loaded.config,
      maybeD1Migrations: input.cloudflare.d1Migrations,
      maybeWranglerEnv,
    });

    const credentials = yield* resolveCloudflareCredentials({
      organization,
      workerName,
      maybeConnection,
      environment: input.env,
      fetchFn: input.fetchFn,
      now: input.now,
    });
    input.maskSecret(credentials.apiToken);

    if (credentials.source === "jive-oidc") {
      for (const step of migrationSteps) {
        if (Option.isSome(step.maybeDatabaseId)) {
          yield* waitForD1Access({
            accountId: credentials.accountId,
            apiToken: credentials.apiToken,
            databaseId: step.maybeDatabaseId.value,
            timeoutMs: DEFAULT_D1_WAIT_TIMEOUT_MS,
            intervalMs: DEFAULT_D1_WAIT_INTERVAL_MS,
            fetchFn: input.fetchFn,
            sleep: input.sleep,
            now: input.now,
          });
        }
      }
    }

    const childEnv = buildWranglerDeployEnv(input.env, credentials);
    const extraConfigArgs = configPathArgs(input.cloudflare);

    for (const step of migrationSteps) {
      const { command, args } = yield* resolveWranglerCommand(input.rootDir, [...step.args, ...extraConfigArgs]);
      yield* Effect.log(`Applying D1 migrations for "${step.databaseName}" (${step.migrationsDir})`);
      const result = yield* osPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command,
        args,
        maybeCwd: Option.some(input.rootDir),
        maybeEnv: Option.some(childEnv),
      });
      if (result.exitCode !== 0) {
        return yield* Effect.fail(formatProcessFailure(`wrangler d1 migrations apply ${step.databaseName}`, result));
      }
    }

    const deployArgs = [
      "deploy",
      ...Option.match(maybeWranglerEnv, {
        onNone: (): ReadonlyArray<string> => [],
        onSome: (wranglerEnv): ReadonlyArray<string> => ["--env", wranglerEnv],
      }),
      ...extraConfigArgs,
    ];
    const deployCmd = yield* resolveWranglerCommand(input.rootDir, deployArgs);
    yield* Effect.log(`Deploying Cloudflare Worker "${workerName}" to ${input.environment}`);
    const deployResult = yield* osPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: deployCmd.command,
      args: deployCmd.args,
      maybeCwd: Option.some(input.rootDir),
      maybeEnv: Option.some(childEnv),
    });
    if (deployResult.exitCode !== 0) {
      return yield* Effect.fail(formatProcessFailure("wrangler deploy", deployResult));
    }

    return {
      workerName,
      environment: input.environment,
      maybeWranglerEnv,
      credentialsSource: credentials.source,
      appliedMigrations: migrationSteps,
    };
  });
}

/** Default runtime dependencies for `deployWorker` when invoked from the CLI. */
export const DEFAULT_DEPLOY_RUNTIME = {
  fetchFn: defaultFetch,
  sleep: defaultSleep,
  now: () => Date.now(),
  maskSecret: (secret: string) => {
    if (Option.contains(Option.fromUndefinedOr(process.env["GITHUB_ACTIONS"]), "true")) {
      process.stdout.write(`::add-mask::${secret}\n`);
    }
  },
} as const;
