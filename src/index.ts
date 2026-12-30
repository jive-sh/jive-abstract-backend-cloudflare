/**
 * Public TypeScript API of `jive-abstract-backend-cloudflare`:
 * - Effect-native Alchemy stack boilerplate helpers (`defineCloudflareBackend`, `createCloudflareStack`, `registerDiscoveredWorkers`, `resolveBackendStateLayer`)
 * - `src/workers/*.ts` Worker entrypoint discovery & validation (`discoverWorkers`, `discoverAndValidateWorkers`, `validateWorkerEntrypoint`, `validateStackEntrypoint`)
 * - Hardcoded plaintext secret auditing (`findPlaintextSecretsInSource`, `auditBackendSecrets`, `formatPlaintextSecretFindings`)
 * - Package manifest schemas (`PackageJsonSchema`, `CloudflareConfigSchema`, `CloudflareEnvironmentConfigSchema`)
 * - Jive CI/CD plan computation (`computeBuildPlan`, `computeDeployPlan`, `computeLegacyDeployPlan`, `resolveWorkerUrl`, `resolveDeployStage`)
 * - Cloudflare credential resolution (env vars + Jive OIDC) and Alchemy build/artifact/deploy orchestration
 */

export {
  DEFAULT_CLOUDFLARE_BACKEND_OPTIONS,
  DEFAULT_CLOUDFLARE_STACK_OPTIONS,
  DEFAULT_REGISTER_WORKERS_OPTIONS,
  JIVE_ALCHEMY_OFFLINE_STATE_ENV,
  createCloudflareStack,
  defineCloudflareBackend,
  isCloudflareWorkerEffect,
  registerDiscoveredWorkers,
  resolveBackendStateLayer,
  type CloudflareBackendOptions,
  type CloudflareProvidedServices,
  type CloudflareStackOptions,
  type CloudflareStackProviderServices,
  type CloudflareWorkerEffect,
  type RegisterDiscoveredWorkersOptions,
} from "./alchemy";

export {
  ALCHEMY_STAGE_PATTERN,
  CLOUDFLARE_CONFIG_KEY,
  CloudflareConfigSchema,
  CloudflareEnvironmentConfigSchema,
  DEFAULT_CLOUDFLARE_CONFIG,
  DEFAULT_DEPLOY_BRANCH,
  DEFAULT_DEPLOY_ENVIRONMENT,
  DEFAULT_DEPLOY_VERB,
  DEFAULT_DIST_DIR,
  DEFAULT_RUNNER,
  DEFAULT_STACK_ENTRYPOINT,
  DEFAULT_WORKERS_DIR,
  PackageJsonSchema,
  resolveCloudflareConfig,
  type CloudflareConfig,
  type CloudflareEnvironmentConfig,
  type PackageJson,
} from "./internal/public/manifest";

export {
  MAX_WORKER_SLUG_LENGTH,
  WORKERS_SOURCE_DIR,
  WORKER_SLUG_PATTERN,
  discoverAndValidateWorkers,
  discoverWorkers,
  discoverWorkersSync,
  isIgnoredWorkerFile,
  validateStackEntrypoint,
  validateWorkerEntrypoint,
  validateWorkerSlug,
  workerSlugToLogicalId,
  type DiscoveredWorker,
  type ValidatedStackEntrypoint,
  type ValidatedWorker,
} from "./internal/public/workers";

export { auditBackendSecrets, findPlaintextSecretsInSource, formatPlaintextSecretFindings, type PlaintextSecretFinding } from "./internal/public/secrets-audit";

export {
  computeBuildPlan,
  computeDeployPlan,
  computeLegacyDeployPlan,
  resolveDeployStage,
  resolveWorkerUrl,
  type ComputeBuildPlanInput,
  type ComputeDeployPlanInput,
} from "./internal/public/plans";

export {
  ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV,
  ACTIONS_ID_TOKEN_REQUEST_URL_ENV,
  ALCHEMY_STAGE_ENV,
  CLOUDFLARE_ACCOUNT_ID_ENV,
  CLOUDFLARE_API_TOKEN_ENV,
  DEFAULT_JIVE_DIRECTORY_URL,
  JIVE_CLOUDFLARE_CONNECTION_ENV,
  JIVE_DIRECTORY_URL_ENV,
  buildAlchemyDeployEnv,
  hasEnvironmentCloudflareCredentials,
  issueJiveCloudflareCredentials,
  resolveCloudflareCredentials,
  type CloudflareCredentials,
  type HttpFetch,
  type IssueCredentialsInput,
} from "./internal/public/credentials";

export {
  BUILD_MANIFEST_FILE,
  DEFAULT_DEPLOY_RUNTIME,
  auditBackend,
  buildBackend,
  deployBackend,
  resolveAlchemyCommand,
  verifyBuildArtifacts,
  type AuditBackendResult,
  type BuildBackendInput,
  type BuildBackendResult,
  type BuildManifest,
  type DeployBackendInput,
  type DeployBackendResult,
  type VerifyBuildArtifactsInput,
  type VerifyBuildArtifactsResult,
} from "./internal/public/operations";
