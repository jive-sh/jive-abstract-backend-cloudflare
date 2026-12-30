import { Option, Schema } from "effect";
import { RunsOn, makeJivePackageJsonSchema } from "jive-abstract-library";

/** Key under `package.json`'s `jive` block for Cloudflare Workers + D1 configuration. */
export const CLOUDFLARE_CONFIG_KEY = "cloudflare";

export const DEFAULT_RUNNER = "ubuntu-latest";
export const DEFAULT_DEPLOY_BRANCH = "main";
export const DEFAULT_DEPLOY_ENVIRONMENT = "Production";
export const DEFAULT_DEPLOY_VERB = "Deploy to";
export const DEFAULT_DIST_DIR = "dist";
export const DEFAULT_MIGRATIONS_DIR = "migrations";

const JiveConnectionId = Schema.NonEmptyString.check(Schema.isPattern(/^cloudflare:[a-z0-9]+$/)).annotate({
  description: 'Jive Cloudflare connector connection ID (e.g. "cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft").',
});

const HttpUrl = Schema.NonEmptyString.check(
  Schema.makeFilter((url: string) =>
    URL.canParse(url) && ["http:", "https:"].includes(new URL(url).protocol) && !/\s/.test(url) ? true : `"${url}" is not an absolute HTTP(S) URL`,
  ),
);

/**
 * Controls which D1 databases run `wrangler d1 migrations apply <db> --remote` during deploy:
 * - `true` (default when `d1_databases` is configured and migrations exist): apply migrations for all configured D1 databases.
 * - `false`: skip D1 migrations.
 * - `string[]`: apply migrations only for the listed D1 database names (or bindings), in order.
 */
export const D1MigrationsConfigSchema = Schema.Union([Schema.Boolean, Schema.Array(Schema.NonEmptyString)]);
export type D1MigrationsConfig = typeof D1MigrationsConfigSchema.Type;

/** Per-environment Cloudflare deployment overrides (e.g. for Staging vs Production). */
export const CloudflareEnvironmentConfigSchema = Schema.Struct({
  url: Schema.OptionFromOptionalKey(HttpUrl),
  wranglerEnv: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  connection: Schema.OptionFromOptionalKey(JiveConnectionId),
  requiredSecrets: Schema.OptionFromOptionalKey(Schema.Array(Schema.NonEmptyString)),
});
export type CloudflareEnvironmentConfig = typeof CloudflareEnvironmentConfigSchema.Type;

/** Optional `jive.cloudflare` block inside a Cloudflare Worker package's `package.json`. */
export const CloudflareConfigSchema = Schema.Struct({
  organization: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  connection: Schema.OptionFromOptionalKey(JiveConnectionId),
  wranglerConfig: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  distDir: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  url: Schema.OptionFromOptionalKey(HttpUrl),
  runsOn: Schema.OptionFromOptionalKey(RunsOn),
  requiredSecrets: Schema.OptionFromOptionalKey(Schema.Array(Schema.NonEmptyString)),
  d1Migrations: Schema.OptionFromOptionalKey(D1MigrationsConfigSchema),
  deployVerb: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  deployBranches: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.NonEmptyArray(Schema.NonEmptyString))),
  environments: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, CloudflareEnvironmentConfigSchema)),
});
export type CloudflareConfig = typeof CloudflareConfigSchema.Type;

/** Empty default configuration used when `jive.cloudflare` is omitted in `package.json`. */
export const DEFAULT_CLOUDFLARE_CONFIG: CloudflareConfig = {
  organization: Option.none(),
  connection: Option.none(),
  wranglerConfig: Option.none(),
  distDir: Option.none(),
  url: Option.none(),
  runsOn: Option.none(),
  requiredSecrets: Option.none(),
  d1Migrations: Option.none(),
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
