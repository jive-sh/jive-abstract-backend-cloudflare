import { OSPlatform, loadPackageJson, withCiStepTiming } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { PackageJsonSchema, resolveCloudflareConfig } from "../../public/manifest";
import { buildWorker } from "../../public/operations";

export const build = makeCicdCommand(
  "build",
  "validate Wrangler configuration and run wrangler deploy --dry-run --outdir dist to verify the Worker bundle",
  function* () {
    const osPlatform = yield* OSPlatform;
    const rootDir = yield* osPlatform.getCurrentDirectory();
    const packageJson = yield* loadPackageJson(PackageJsonSchema);
    const cloudflare = resolveCloudflareConfig(packageJson);
    yield* withCiStepTiming("build:wrangler", buildWorker({ rootDir, cloudflare }));
  },
);
