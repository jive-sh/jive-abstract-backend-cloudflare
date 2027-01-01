import { Option, Record, Schema } from "effect";
import { RunsOn, makeJivePackageJsonSchema } from "jive-abstract-library";

/** Key under `package.json`'s `jive` block for Alchemy Cloudflare backend configuration. */
export const CLOUDFLARE_CONFIG_KEY = "cloudflare";

export const DEFAULT_RUNNER = "ubuntu-latest";
export const DEFAULT_DEPLOY_BRANCH = "main";
export const DEFAULT_DEPLOY_ENVIRONMENT = "Production";
export const DEFAULT_DEPLOY_VERB = "Deploy to";
export const DEFAULT_DIST_DIR = "dist";
export const DEFAULT_STACK_ENTRYPOINT = "alchemy.run.ts";
export const DEFAULT_WORKERS_DIR = "src/workers";
export const DEFAULT_D1_READINESS_TIMEOUT_MS = 60_000;
export const DEFAULT_D1_READINESS_INTERVAL_MS = 2_000;

/**
 * Environment variable set by `jive-backend-cloudflare cicd build` during credential-free CI builds
 * so `resolveBackendStateLayer` uses `Alchemy.inMemoryState()` instead of probing Cloudflare State Store.
 */
export const JIVE_ALCHEMY_OFFLINE_STATE_ENV = "JIVE_ALCHEMY_OFFLINE_STATE";

/** Matches Alchemy's `--stage` and `$ALCHEMY_STAGE` validation pattern. */
export const ALCHEMY_STAGE_PATTERN = /^[a-z0-9]+(?:[-_a-z0-9]+)*$/i;

/** Matches valid Jive `backend-host.deployment` grant instance names (1-63 lowercase alphanumeric + hyphens). */
export const DEPLOYMENT_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Matches valid Cloudflare D1 database IDs (UUID or alphanumeric-hyphen identifier, no path characters). */
export const D1_DATABASE_ID_PATTERN = /^[a-z0-9-]+$/i;

const JiveConnectionId = Schema.NonEmptyString.check(Schema.isPattern(/^cloudflare:[a-z0-9]+$/)).annotate({
  description:
    "@deprecated Hardcoded connection IDs are retired; cicd deploy resolves the repository's bound backend-host.deployment connection via organization CI sessions.",
});

const DeploymentName = Schema.NonEmptyString.check(Schema.isPattern(DEPLOYMENT_NAME_PATTERN)).annotate({
  description: 'Jive backend-host.deployment grant instance override (e.g. "jive-skill-sync", "jive-edge").',
});

const D1DatabaseId = Schema.NonEmptyString.check(Schema.isPattern(D1_DATABASE_ID_PATTERN)).annotate({
  description: "Cloudflare D1 database ID to poll for freshly issued deploy token readiness before alchemy deploy.",
});

const PositiveIntegerMs = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0));

const AlchemyStageName = Schema.NonEmptyString.check(Schema.isPattern(ALCHEMY_STAGE_PATTERN)).annotate({
  description: 'Alchemy stage name (e.g. "prod", "staging", "preview").',
});

const HttpUrl = Schema.NonEmptyString.check(
  Schema.makeFilter((url: string) =>
    URL.canParse(url) && ["http:", "https:"].includes(new URL(url).protocol) && !/\s/.test(url) ? true : `"${url}" is not an absolute HTTP(S) URL`,
  ),
);

/** Per-environment Cloudflare / Alchemy deployment overrides (e.g. for Staging vs Production). */
export const CloudflareEnvironmentConfigSchema = Schema.Struct({
  url: Schema.OptionFromOptionalKey(HttpUrl),
  stage: Schema.OptionFromOptionalKey(AlchemyStageName),
  connection: Schema.OptionFromOptionalKey(JiveConnectionId),
  deploymentName: Schema.OptionFromOptionalKey(DeploymentName),
  d1DatabaseId: Schema.OptionFromOptionalKey(D1DatabaseId),
  d1ReadinessDatabaseIds: Schema.OptionFromOptionalKey(Schema.Array(D1DatabaseId)),
  d1ReadinessTimeoutMs: Schema.OptionFromOptionalKey(PositiveIntegerMs),
  d1ReadinessIntervalMs: Schema.OptionFromOptionalKey(PositiveIntegerMs),
  requiredSecrets: Schema.OptionFromOptionalKey(Schema.Array(Schema.NonEmptyString)),
  adopt: Schema.OptionFromOptionalKey(Schema.Boolean),
  force: Schema.OptionFromOptionalKey(Schema.Boolean),
});
export type CloudflareEnvironmentConfig = typeof CloudflareEnvironmentConfigSchema.Type;

/** Empty default per-environment override configuration. */
export const DEFAULT_CLOUDFLARE_ENVIRONMENT_CONFIG: CloudflareEnvironmentConfig = {
  url: Option.none(),
  stage: Option.none(),
  connection: Option.none(),
  deploymentName: Option.none(),
  d1DatabaseId: Option.none(),
  d1ReadinessDatabaseIds: Option.none(),
  d1ReadinessTimeoutMs: Option.none(),
  d1ReadinessIntervalMs: Option.none(),
  requiredSecrets: Option.none(),
  adopt: Option.none(),
  force: Option.none(),
};

/** Optional `jive.cloudflare` block inside an Alchemy Cloudflare backend package's `package.json`. */
export const CloudflareConfigSchema = Schema.Struct({
  organization: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  connection: Schema.OptionFromOptionalKey(JiveConnectionId),
  deploymentName: Schema.OptionFromOptionalKey(DeploymentName),
  d1DatabaseId: Schema.OptionFromOptionalKey(D1DatabaseId),
  d1ReadinessDatabaseIds: Schema.OptionFromOptionalKey(Schema.Array(D1DatabaseId)),
  d1ReadinessTimeoutMs: Schema.OptionFromOptionalKey(PositiveIntegerMs),
  d1ReadinessIntervalMs: Schema.OptionFromOptionalKey(PositiveIntegerMs),
  stackEntrypoint: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  workersDir: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  distDir: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  stage: Schema.OptionFromOptionalKey(AlchemyStageName),
  url: Schema.OptionFromOptionalKey(HttpUrl),
  runsOn: Schema.OptionFromOptionalKey(RunsOn),
  requiredSecrets: Schema.OptionFromOptionalKey(Schema.Array(Schema.NonEmptyString)),
  deployVerb: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  deployBranches: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.NonEmptyArray(Schema.NonEmptyString))),
  environments: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, CloudflareEnvironmentConfigSchema)),
});
export type CloudflareConfig = typeof CloudflareConfigSchema.Type;

/** Empty default configuration used when `jive.cloudflare` is omitted in `package.json`. */
export const DEFAULT_CLOUDFLARE_CONFIG: CloudflareConfig = {
  organization: Option.none(),
  connection: Option.none(),
  deploymentName: Option.none(),
  d1DatabaseId: Option.none(),
  d1ReadinessDatabaseIds: Option.none(),
  d1ReadinessTimeoutMs: Option.none(),
  d1ReadinessIntervalMs: Option.none(),
  stackEntrypoint: Option.none(),
  workersDir: Option.none(),
  distDir: Option.none(),
  stage: Option.none(),
  url: Option.none(),
  runsOn: Option.none(),
  requiredSecrets: Option.none(),
  deployVerb: Option.none(),
  deployBranches: Option.none(),
  environments: Option.none(),
};

/** The `package.json` schema for a package built and deployed by `jive-abstract-backend-cloudflare`. */
export const PackageJsonSchema = makeJivePackageJsonSchema({
  [CLOUDFLARE_CONFIG_KEY]: Schema.OptionFromOptionalKey(CloudflareConfigSchema),
});
export type PackageJson = typeof PackageJsonSchema.Type;

/** Returns the resolved `CloudflareConfig`, defaulting to `DEFAULT_CLOUDFLARE_CONFIG` when `jive.cloudflare` is omitted. */
export function resolveCloudflareConfig(packageJson: PackageJson): CloudflareConfig {
  return Option.getOrElse(packageJson.jive[CLOUDFLARE_CONFIG_KEY], () => DEFAULT_CLOUDFLARE_CONFIG);
}

/**
 * Resolves the Jive `backend-host.deployment` grant instance name for a deployment environment, checking:
 * 1. `jive.cloudflare.environments[environment].deploymentName`
 * 2. `jive.cloudflare.deploymentName`
 * 3. `packageName` from `package.json`.
 */
export function resolveDeploymentName(input: { readonly packageName: string; readonly cloudflare: CloudflareConfig; readonly environment: string }): string {
  const maybeEnvConfig = Option.flatMap(input.cloudflare.environments, (envs) => Record.get(envs, input.environment));
  const maybeEnvDeploymentName = Option.flatMap(maybeEnvConfig, (cfg) => cfg.deploymentName);
  return Option.getOrElse(
    Option.orElse(maybeEnvDeploymentName, () => input.cloudflare.deploymentName),
    () => input.packageName,
  );
}
