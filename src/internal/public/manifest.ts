import { Option, Schema } from "effect";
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

/**
 * Environment variable set by `jive-backend-cloudflare cicd build` during credential-free CI builds
 * so `resolveBackendStateLayer` uses `Alchemy.inMemoryState()` instead of probing Cloudflare State Store.
 */
export const JIVE_ALCHEMY_OFFLINE_STATE_ENV = "JIVE_ALCHEMY_OFFLINE_STATE";

/** Matches Alchemy's `--stage` and `$ALCHEMY_STAGE` validation pattern. */
export const ALCHEMY_STAGE_PATTERN = /^[a-z0-9]+(?:[-_a-z0-9]+)*$/i;

const JiveConnectionId = Schema.NonEmptyString.check(Schema.isPattern(/^cloudflare:[a-z0-9]+$/)).annotate({
  description: 'Jive Cloudflare connector connection ID (e.g. "cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft").',
});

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
  requiredSecrets: Schema.OptionFromOptionalKey(Schema.Array(Schema.NonEmptyString)),
  adopt: Schema.OptionFromOptionalKey(Schema.Boolean),
  force: Schema.OptionFromOptionalKey(Schema.Boolean),
});
export type CloudflareEnvironmentConfig = typeof CloudflareEnvironmentConfigSchema.Type;

/** Optional `jive.cloudflare` block inside an Alchemy Cloudflare backend package's `package.json`. */
export const CloudflareConfigSchema = Schema.Struct({
  organization: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  connection: Schema.OptionFromOptionalKey(JiveConnectionId),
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
