import { Array as Arr, Effect, Option, Record } from "effect";
import type { BuildPlan, DeployPlan, PipelineContext, RunsOn, UnifiedDeployPlan } from "jive-abstract-library";
import {
  ALCHEMY_STAGE_PATTERN,
  DEFAULT_DEPLOY_BRANCH,
  DEFAULT_DEPLOY_ENVIRONMENT,
  DEFAULT_DEPLOY_VERB,
  DEFAULT_RUNNER,
  type CloudflareConfig,
  type CloudflareEnvironmentConfig,
} from "./manifest";

const BASE_BUILD_TARGET = "base";

/** Inputs to `computeBuildPlan`. */
export interface ComputeBuildPlanInput {
  readonly cloudflare: CloudflareConfig;
  readonly maybeContext: Option.Option<PipelineContext>;
}

/** Inputs to `computeDeployPlan` and `computeLegacyDeployPlan`. */
export interface ComputeDeployPlanInput {
  readonly packageName: string;
  readonly cloudflare: CloudflareConfig;
  readonly context: PipelineContext;
}

/** Computes the plan-driven `BuildPlan` for an Alchemy Cloudflare backend package. */
export function computeBuildPlan(input: ComputeBuildPlanInput): BuildPlan {
  if (Option.isSome(input.maybeContext)) {
    const eventType = input.maybeContext.value.event.type;
    if (eventType !== "PULL_REQUEST" && eventType !== "COMMIT" && eventType !== "DIRECT_WORKFLOW_RUN") {
      return { tasks: [], ordering: "parallel" };
    }
  }
  const runsOn: RunsOn = Option.getOrElse(input.cloudflare.runsOn, () => DEFAULT_RUNNER);
  const requiredSecrets = Option.getOrElse(input.cloudflare.requiredSecrets, (): ReadonlyArray<string> => []);
  return {
    tasks: [
      {
        id: BASE_BUILD_TARGET,
        runsOn,
        requiredSecrets: [...requiredSecrets],
      },
    ],
    ordering: "parallel",
  };
}

function findEnvironmentConfig(cloudflare: CloudflareConfig, environment: string): Option.Option<CloudflareEnvironmentConfig> {
  return Option.flatMap(cloudflare.environments, (envs) => Record.get(envs, environment));
}

function sanitizePackageSlug(packageName: string): string {
  const withoutScope = packageName.replace(/^@[^/]+\//, "");
  const slug = withoutScope
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : "cloudflare-backend";
}

/**
 * Resolves the Alchemy `--stage` value for a deployment environment, checking:
 * 1. `jive.cloudflare.environments[environment].stage`
 * 2. `jive.cloudflare.stage`
 * 3. Normalized environment name (e.g. `"Production"` -> `"production"`, `"Staging"` -> `"staging"`).
 */
export function resolveDeployStage(input: { readonly cloudflare: CloudflareConfig; readonly environment: string }): string {
  const maybeEnvConfig = findEnvironmentConfig(input.cloudflare, input.environment);
  const maybeEnvStage = Option.flatMap(maybeEnvConfig, (cfg) => cfg.stage);
  if (Option.isSome(maybeEnvStage)) return maybeEnvStage.value;
  if (Option.isSome(input.cloudflare.stage)) return input.cloudflare.stage.value;

  const normalized = input.environment
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return normalized.length > 0 && ALCHEMY_STAGE_PATTERN.test(normalized) ? normalized : "production";
}

/**
 * Resolves the public HTTPS URL for a Cloudflare backend deployment in `environment`, checking:
 * 1. `jive.cloudflare.environments[environment].url`
 * 2. `jive.cloudflare.url`
 * 3. Fallback `https://<package-slug>.workers.dev/`
 */
export function resolveWorkerUrl(input: { readonly packageName: string; readonly cloudflare: CloudflareConfig; readonly environment: string }): string {
  const maybeEnvConfig = findEnvironmentConfig(input.cloudflare, input.environment);
  const maybeExplicitEnvUrl = Option.flatMap(maybeEnvConfig, (cfg) => cfg.url);
  if (Option.isSome(maybeExplicitEnvUrl)) return maybeExplicitEnvUrl.value;

  if (Option.isSome(input.cloudflare.url)) return input.cloudflare.url.value;

  return `https://${sanitizePackageSlug(input.packageName)}.workers.dev/`;
}

function selectDeployEnvironments(cloudflare: CloudflareConfig, context: PipelineContext): ReadonlyArray<string> {
  if (context.event.type !== "COMMIT" && context.event.type !== "DIRECT_WORKFLOW_RUN") {
    return [];
  }
  const branches: Readonly<Record<string, ReadonlyArray<string>>> = Option.getOrElse(cloudflare.deployBranches, () => ({
    [DEFAULT_DEPLOY_BRANCH]: [DEFAULT_DEPLOY_ENVIRONMENT],
  }));
  return Option.getOrElse(Record.get(branches, context.sourceBranch), (): ReadonlyArray<string> => []);
}

/** Computes the unified `UnifiedDeployPlan` for an Alchemy Cloudflare backend package. */
export function computeDeployPlan(input: ComputeDeployPlanInput): UnifiedDeployPlan {
  const environments = selectDeployEnvironments(input.cloudflare, input.context);
  if (environments.length === 0) {
    return { tasks: [], ordering: "sequential" };
  }

  const verb = Option.getOrElse(input.cloudflare.deployVerb, () => DEFAULT_DEPLOY_VERB);
  const runsOn: RunsOn = Option.getOrElse(input.cloudflare.runsOn, () => DEFAULT_RUNNER);
  const baseSecrets = Option.getOrElse(input.cloudflare.requiredSecrets, (): ReadonlyArray<string> => []);

  const tasks = environments.map((environment) => {
    const maybeEnvConfig = findEnvironmentConfig(input.cloudflare, environment);
    const envSecrets = Option.getOrElse(
      Option.flatMap(maybeEnvConfig, (cfg) => cfg.requiredSecrets),
      (): ReadonlyArray<string> => [],
    );
    const requiredSecrets = Arr.dedupe([...baseSecrets, ...envSecrets]);
    return {
      name: `${verb} ${environment}`,
      environment,
      url: resolveWorkerUrl({
        packageName: input.packageName,
        cloudflare: input.cloudflare,
        environment,
      }),
      runsOn,
      requiredSecrets: [...requiredSecrets],
    };
  });

  return {
    tasks,
    ordering: "sequential",
  };
}

/** Computes the legacy per-environment `DeployPlan` when `JIVE_DEPLOY_ENVIRONMENT` is set. */
export function computeLegacyDeployPlan(input: ComputeDeployPlanInput & { readonly environment: string }): Effect.Effect<DeployPlan, string> {
  const environments = selectDeployEnvironments(input.cloudflare, input.context);
  if (!environments.includes(input.environment)) {
    return Effect.succeed({ deploy: false } as const);
  }
  const url = resolveWorkerUrl({
    packageName: input.packageName,
    cloudflare: input.cloudflare,
    environment: input.environment,
  });
  return Effect.succeed({ deploy: true, url } as const);
}
