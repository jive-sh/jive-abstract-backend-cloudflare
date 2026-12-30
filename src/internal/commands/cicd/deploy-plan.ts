import { Effect, Option, Record, Schema, pipe } from "effect";
import { DeployPlan, OSPlatform, UnifiedDeployPlan, currentEnvironment, loadPackageJson } from "jive-abstract-library";
import { makePipelineCommand } from "../../common/command";
import { DEPLOY_ENVIRONMENT_ENV_VAR_NAME } from "../../common/constants";
import { PackageJsonSchema, resolveCloudflareConfig } from "../../public/manifest";
import { computeDeployPlan, computeLegacyDeployPlan } from "../../public/plans";
import { loadWranglerConfig } from "../../public/wrangler";

export const deployPlan = makePipelineCommand(
  "deploy-plan",
  "print the unified deploy plan (or legacy per-environment deploy plan when JIVE_DEPLOY_ENVIRONMENT is set) as JSON",
  function* (context) {
    const osPlatform = yield* OSPlatform;
    const rootDir = yield* osPlatform.getCurrentDirectory();
    const packageJson = yield* loadPackageJson(PackageJsonSchema);
    const cloudflare = resolveCloudflareConfig(packageJson);
    const loaded = yield* loadWranglerConfig(rootDir, cloudflare.wranglerConfig);

    const maybeEnvironment = yield* Effect.sync(() =>
      pipe(
        Record.get(currentEnvironment(), DEPLOY_ENVIRONMENT_ENV_VAR_NAME),
        Option.map((value) => value.trim()),
        Option.filter((value) => value.length > 0),
      ),
    );

    if (Option.isSome(maybeEnvironment)) {
      const plan = yield* computeLegacyDeployPlan({
        cloudflare,
        wrangler: loaded.config,
        context,
        environment: maybeEnvironment.value,
      });
      const encoded = yield* pipe(
        Schema.encodeUnknownEffect(DeployPlan, { onExcessProperty: "error" })(plan),
        Effect.mapError((e) => `deploy-plan produced an invalid plan: ${e.message}`),
      );
      process.stdout.write(`${JSON.stringify(encoded)}\n`);
      return;
    }

    const plan = computeDeployPlan({ cloudflare, wrangler: loaded.config, context });
    if (plan.tasks.length === 0) {
      yield* Effect.log(
        `Skipping Cloudflare deploy for "${loaded.config.name}": branch "${context.sourceBranch}" on event ${context.event.type} has no deploy targets`,
      );
    } else {
      for (const task of plan.tasks) {
        yield* Effect.log(`${task.environment} is served at ${task.url}`);
      }
    }

    const encoded = yield* pipe(
      Schema.encodeUnknownEffect(UnifiedDeployPlan, { onExcessProperty: "error" })(plan),
      Effect.mapError((e) => `deploy-plan produced an invalid unified plan: ${e.message}`),
    );
    process.stdout.write(`${JSON.stringify(encoded)}\n`);
  },
);
