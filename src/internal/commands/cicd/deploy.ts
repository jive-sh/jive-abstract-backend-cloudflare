import { Effect } from "effect";
import { OSPlatform, currentEnvironment, loadPackageJson, withCiStepTiming } from "jive-abstract-library";
import { makeDeployCommand } from "../../common/command";
import { PackageJsonSchema, resolveCloudflareConfig } from "../../public/manifest";
import { DEFAULT_DEPLOY_RUNTIME, deployWorker } from "../../public/operations";

export const deploy = makeDeployCommand(
  "deploy",
  "apply configured D1 migrations and deploy the Cloudflare Worker via Wrangler using Jive OIDC or Cloudflare environment credentials",
  function* ({ environment, context }) {
    const osPlatform = yield* OSPlatform;
    const rootDir = yield* osPlatform.getCurrentDirectory();
    const packageJson = yield* loadPackageJson(PackageJsonSchema);
    const cloudflare = resolveCloudflareConfig(packageJson);
    const result = yield* withCiStepTiming(
      "deploy:cloudflare",
      deployWorker({
        rootDir,
        cloudflare,
        environment,
        context,
        env: currentEnvironment(),
        ...DEFAULT_DEPLOY_RUNTIME,
      }),
    );
    yield* Effect.log(
      `Deployed Worker "${result.workerName}" to ${result.environment} (${result.appliedMigrations.length} D1 migration target(s), credentials: ${result.credentialsSource})`,
    );
  },
);
