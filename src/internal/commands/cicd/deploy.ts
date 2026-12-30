import { Effect } from "effect";
import { OSPlatform, currentEnvironment, loadPackageJson, withCiStepTiming } from "jive-abstract-library";
import { makeDeployCommand } from "../../common/command";
import { PackageJsonSchema, resolveCloudflareConfig } from "../../public/manifest";
import { DEFAULT_DEPLOY_RUNTIME, deployBackend } from "../../public/operations";

export const deploy = makeDeployCommand(
  "deploy",
  "resolve Cloudflare credentials (env vars or Jive OIDC) and deploy the Alchemy Cloudflare stack",
  function* ({ environment, context }) {
    const osPlatform = yield* OSPlatform;
    const rootDir = yield* osPlatform.getCurrentDirectory();
    const packageJson = yield* loadPackageJson(PackageJsonSchema);
    const cloudflare = resolveCloudflareConfig(packageJson);
    const result = yield* withCiStepTiming(
      "deploy:alchemy",
      deployBackend({
        rootDir,
        packageName: packageJson.name,
        cloudflare,
        environment,
        context,
        env: currentEnvironment(),
        ...DEFAULT_DEPLOY_RUNTIME,
      }),
    );
    yield* Effect.log(
      `Deployed Cloudflare backend "${result.packageName}" via Alchemy to ${result.environment} (stage: ${result.stage}, ${result.workerCount} worker(s), credentials: ${result.credentialsSource})`,
    );
  },
);
