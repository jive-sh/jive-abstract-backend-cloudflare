import { Array as Arr, Effect, Option, Record } from "effect";
import type { BuildPlan, DeployPlan, PipelineContext, RunsOn, UnifiedDeployPlan } from "jive-abstract-library";
import {
  DEFAULT_DEPLOY_BRANCH,
  DEFAULT_DEPLOY_ENVIRONMENT,
  DEFAULT_DEPLOY_VERB,
  DEFAULT_RUNNER,
  type CloudflareConfig,
  type CloudflareEnvironmentConfig,
} from "./manifest";
import type { Route, WranglerConfig } from "./wrangler";

const BASE_BUILD_TARGET = "base";

/** Inputs to `computeBuildPlan`. */
export interface ComputeBuildPlanInput {
  readonly cloudflare: CloudflareConfig;
  readonly maybeContext: Option.Option<PipelineContext>;
}

/** Inputs to `computeDeployPlan` and `computeLegacyDeployPlan`. */
export interface ComputeDeployPlanInput {
  readonly cloudflare: CloudflareConfig;
  readonly wrangler: WranglerConfig;
  readonly context: PipelineContext;
}

/** Computes the plan-driven `BuildPlan` for a Cloudflare Worker package. */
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

function normalizeRouteToUrl(route: Route): Option.Option<string> {
  const rawPattern = typeof route === "string" ? route : route.pattern;
  const trimmed = rawPattern.trim();
  if (trimmed.length === 0) return Option.none();
  const withoutWildcard = trimmed.replace(/\/\*+$/, "").replace(/^\*\./, "");
  const candidate = /^https?:\/\//i.test(withoutWildcard) ? withoutWildcard : `https://${withoutWildcard}`;
  if (!URL.canParse(candidate)) return Option.none();
  const parsed = new URL(candidate);
  return Option.some(parsed.pathname === "/" ? parsed.toString() : `${parsed.origin}${parsed.pathname}`);
}

function findEnvironmentConfig(cloudflare: CloudflareConfig, environment: string): Option.Option<CloudflareEnvironmentConfig> {
  return Option.flatMap(cloudflare.environments, (envs) => Record.get(envs, environment));
}

/**
 * Resolves the public HTTPS URL for a Worker deployment in `environment`, checking:
 * 1. `jive.cloudflare.environments[environment].url`
 * 2. `jive.cloudflare.url`
 * 3. Wrangler `env.<wranglerEnv>.routes` / `routes` / `route`
 * 4. Fallback `https://<worker-name>.workers.dev/`
 */
export function resolveWorkerUrl(input: { readonly cloudflare: CloudflareConfig; readonly wrangler: WranglerConfig; readonly environment: string }): string {
  const maybeEnvConfig = findEnvironmentConfig(input.cloudflare, input.environment);
  const maybeExplicitEnvUrl = Option.flatMap(maybeEnvConfig, (cfg) => cfg.url);
  if (Option.isSome(maybeExplicitEnvUrl)) return maybeExplicitEnvUrl.value;

  if (Option.isSome(input.cloudflare.url)) return input.cloudflare.url.value;

  const maybeWranglerEnvName = Option.flatMap(maybeEnvConfig, (cfg) => cfg.wranglerEnv);
  const maybeWranglerEnvBlock = Option.flatMap(maybeWranglerEnvName, (envName) => Option.flatMap(input.wrangler.env, (envs) => Record.get(envs, envName)));

  const routes: Array<Route> = [];
  if (Option.isSome(maybeWranglerEnvBlock)) {
    if (Option.isSome(maybeWranglerEnvBlock.value.routes)) {
      routes.push(...maybeWranglerEnvBlock.value.routes.value);
    }
    if (Option.isSome(maybeWranglerEnvBlock.value.route)) {
      routes.push(maybeWranglerEnvBlock.value.route.value);
    }
  }
  if (Option.isSome(input.wrangler.routes)) {
    routes.push(...input.wrangler.routes.value);
  }
  if (Option.isSome(input.wrangler.route)) {
    routes.push(input.wrangler.route.value);
  }

  for (const route of routes) {
    const maybeUrl = normalizeRouteToUrl(route);
    if (Option.isSome(maybeUrl)) return maybeUrl.value;
  }

  const workerName = Option.getOrElse(
    Option.flatMap(maybeWranglerEnvBlock, (block) => block.name),
    () => input.wrangler.name,
  );
  return `https://${workerName}.workers.dev/`;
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

/** Computes the unified `UnifiedDeployPlan` for a Cloudflare Worker package. */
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
      url: resolveWorkerUrl({ cloudflare: input.cloudflare, wrangler: input.wrangler, environment }),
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
    cloudflare: input.cloudflare,
    wrangler: input.wrangler,
    environment: input.environment,
  });
  return Effect.succeed({ deploy: true, url } as const);
}
