/**
 * Public TypeScript API of `jive-abstract-backend-cloudflare`:
 * - Package manifest schemas (`PackageJsonSchema`, `CloudflareConfigSchema`, `D1MigrationsConfigSchema`)
 * - Wrangler config parsing, Effect Schema validation, and `[vars]` plaintext secret auditing
 * - D1 migration planning (`planD1Migrations`, `resolveD1MigrationTargets`, `resolveD1Databases`)
 * - Jive CI/CD plan computation (`computeBuildPlan`, `computeDeployPlan`, `computeLegacyDeployPlan`, `resolveWorkerUrl`)
 * - Cloudflare credential resolution (env vars + Jive OIDC) and Worker build/artifact/deploy orchestration
 */

export {
  CLOUDFLARE_CONFIG_KEY,
  CloudflareConfigSchema,
  CloudflareEnvironmentConfigSchema,
  D1MigrationsConfigSchema,
  DEFAULT_CLOUDFLARE_CONFIG,
  DEFAULT_DEPLOY_BRANCH,
  DEFAULT_DEPLOY_ENVIRONMENT,
  DEFAULT_DEPLOY_VERB,
  DEFAULT_DIST_DIR,
  DEFAULT_MIGRATIONS_DIR,
  DEFAULT_RUNNER,
  PackageJsonSchema,
  resolveCloudflareConfig,
  type CloudflareConfig,
  type CloudflareEnvironmentConfig,
  type D1MigrationsConfig,
  type PackageJson,
} from "./internal/public/manifest";

export {
  D1DatabaseSchema,
  RouteSchema,
  WRANGLER_CONFIG_FILENAMES,
  WranglerConfigSchema,
  WranglerEnvOverrideSchema,
  findPlaintextSecrets,
  findWranglerConfigFile,
  formatPlaintextSecretFindings,
  inferWranglerFormat,
  loadWranglerConfig,
  parseWranglerConfigText,
  parseWranglerRawText,
  validateWranglerConfig,
  type D1Database,
  type LoadedWranglerConfig,
  type PlaintextSecretFinding,
  type Route,
  type WranglerConfig,
  type WranglerConfigFormat,
  type WranglerEnvOverride,
} from "./internal/public/wrangler";

export {
  planD1Migrations,
  resolveD1Databases,
  resolveD1MigrationTargets,
  type D1MigrationStep,
  type PlanD1MigrationsInput,
} from "./internal/public/d1-migrations";

export {
  computeBuildPlan,
  computeDeployPlan,
  computeLegacyDeployPlan,
  resolveWorkerUrl,
  type ComputeBuildPlanInput,
  type ComputeDeployPlanInput,
} from "./internal/public/plans";

export {
  ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV,
  ACTIONS_ID_TOKEN_REQUEST_URL_ENV,
  CLOUDFLARE_ACCOUNT_ID_ENV,
  CLOUDFLARE_API_TOKEN_ENV,
  DEFAULT_JIVE_DIRECTORY_URL,
  JIVE_CLOUDFLARE_CONNECTION_ENV,
  JIVE_DIRECTORY_URL_ENV,
  buildWranglerDeployEnv,
  issueJiveCloudflareCredentials,
  resolveCloudflareCredentials,
  waitForD1Access,
  type CloudflareCredentials,
  type HttpFetch,
  type IssueCredentialsInput,
  type WaitForD1AccessInput,
} from "./internal/public/credentials";

export {
  DEFAULT_DEPLOY_RUNTIME,
  auditWranglerConfig,
  buildWorker,
  deployWorker,
  verifyDistArtifacts,
  type BuildWorkerInput,
  type BuildWorkerResult,
  type DeployWorkerInput,
  type DeployWorkerResult,
  type VerifyDistArtifactsInput,
  type VerifyDistArtifactsResult,
} from "./internal/public/operations";
