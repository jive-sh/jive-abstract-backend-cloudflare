/**
 * Public TypeScript API of `jive-abstract-backend-cloudflare`:
 * - Effect-native Alchemy stack boilerplate helpers (`defineCloudflareBackend`, `createCloudflareStack`, `registerDiscoveredWorkers`, `resolveBackendStateLayer`)
 * - `src/workers/*.ts` Worker entrypoint discovery & validation (`discoverWorkers`, `discoverAndValidateWorkers`, `validateWorkerEntrypoint`, `validateStackEntrypoint`)
 * - Hardcoded plaintext secret auditing (`findPlaintextSecretsInSource`, `auditBackendSecrets`, `formatPlaintextSecretFindings`)
 * - Package manifest schemas (`PackageJsonSchema`, `CloudflareConfigSchema`, `CloudflareEnvironmentConfigSchema`)
 * - Jive CI/CD plan computation (`computeBuildPlan`, `computeDeployPlan`, `computeLegacyDeployPlan`, `resolveWorkerUrl`, `resolveDeployStage`)
 * - Cloudflare credential resolution (organization CI sessions in CI + local env vars outside CI), D1 token-readiness polling (`waitForD1Access`), and Alchemy build/artifact/deploy orchestration
 */

export {
  DEFAULT_CLOUDFLARE_BACKEND_OPTIONS,
  DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS,
  DEFAULT_CLOUDFLARE_STACK_OPTIONS,
  DEFAULT_D1_STATE_DATABASE_NAME,
  DEFAULT_REGISTER_WORKERS_OPTIONS,
  JIVE_ALCHEMY_OFFLINE_STATE_ENV,
  JIVE_ALCHEMY_STATE_D1_ID_ENV,
  JIVE_ALCHEMY_STATE_D1_NAME_ENV,
  cloudflareD1State,
  createCloudflareStack,
  defineCloudflareBackend,
  isCloudflareWorkerEffect,
  makeCloudflareD1StateService,
  registerDiscoveredWorkers,
  resolveBackendStateLayer,
  type CloudflareBackendOptions,
  type CloudflareD1StateOptions,
  type CloudflareProvidedServices,
  type CloudflareStackOptions,
  type CloudflareStackProviderServices,
  type CloudflareWorkerEffect,
  type RegisterDiscoveredWorkersOptions,
  type WorkerRegistrationMode,
} from "./alchemy";

export {
  ALCHEMY_STAGE_PATTERN,
  CLOUDFLARE_CONFIG_KEY,
  CloudflareConfigSchema,
  CloudflareEnvironmentConfigSchema,
  D1_DATABASE_ID_PATTERN,
  DEFAULT_CLOUDFLARE_CONFIG,
  DEFAULT_CLOUDFLARE_ENVIRONMENT_CONFIG,
  DEFAULT_D1_READINESS_INTERVAL_MS,
  DEFAULT_D1_READINESS_TIMEOUT_MS,
  DEFAULT_DEPLOY_BRANCH,
  DEFAULT_DEPLOY_ENVIRONMENT,
  DEFAULT_DEPLOY_VERB,
  DEFAULT_DIST_DIR,
  DEFAULT_RUNNER,
  DEFAULT_STACK_ENTRYPOINT,
  DEFAULT_WORKERS_DIR,
  DEPLOYMENT_NAME_PATTERN,
  PackageJsonSchema,
  resolveCloudflareConfig,
  resolveDeploymentName,
  type CloudflareConfig,
  type CloudflareEnvironmentConfig,
  type PackageJson,
} from "./internal/public/manifest";

export {
  CLOUDFLARE_VIRTUAL_MODULE_PREFIX,
  MAX_WORKER_SLUG_LENGTH,
  WORKERS_SOURCE_DIR,
  WORKER_SLUG_PATTERN,
  discoverAndValidateWorkers,
  discoverWorkers,
  discoverWorkersSync,
  hasCloudflareVirtualModuleImport,
  isIgnoredWorkerFile,
  scanWorkerExportsSync,
  validateStackEntrypoint,
  validateWorkerEntrypoint,
  validateWorkerSlug,
  workerImportsCloudflareVirtualModuleSync,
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
  BACKEND_HOST_PROVIDER,
  CI_ENV,
  CI_SESSION_PATH,
  CLOUDFLARE_ACCOUNT_ID_ENV,
  CLOUDFLARE_API_TOKEN_ENV,
  DEFAULT_JIVE_DIRECTORY_URL,
  DEPLOYMENT_RESOURCE,
  DiscoveredCatalogSchema,
  GITHUB_ACTIONS_ENV,
  GITHUB_REPOSITORY_ID_ENV,
  JIVE_CLOUDFLARE_CONNECTION_ENV,
  JIVE_CLOUDFLARE_D1_READINESS_IDS_ENV,
  JIVE_DIRECTORY_URL_ENV,
  JIVE_ORGANIZATION_HTTP_URL_ENV,
  buildAlchemyDeployEnv,
  hasEnvironmentCloudflareCredentials,
  isCiEnvironment,
  issueJiveCloudflareCredentials,
  parseD1ReadinessDatabaseIdsEnv,
  resolveCloudflareCredentials,
  resolveDeploymentConnectionId,
  waitForD1Access,
  type CloudflareCredentials,
  type DiscoveredCatalog,
  type HttpFetch,
  type IssueCredentialsInput,
  type WaitForD1AccessInput,
} from "./internal/public/credentials";

export { backendAuditPhase } from "./internal/commands/cicd/audit";

export {
  BUILD_MANIFEST_FILE,
  DEFAULT_DEPLOY_RUNTIME,
  auditBackend,
  buildBackend,
  deployBackend,
  maskSecretCommand,
  resolveAlchemyCommand,
  resolveD1ReadinessConfig,
  verifyBuildArtifacts,
  type AuditBackendResult,
  type BuildBackendInput,
  type BuildBackendResult,
  type BuildManifest,
  type DeployBackendInput,
  type DeployBackendResult,
  type ResolvedD1ReadinessConfig,
  type VerifyBuildArtifactsInput,
  type VerifyBuildArtifactsResult,
} from "./internal/public/operations";
