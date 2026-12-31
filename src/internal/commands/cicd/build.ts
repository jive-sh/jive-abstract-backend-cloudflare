import { Effect, Option } from "effect";
import { OSPlatform, buildPackageManifest, currentEnvironment, withCiStepTiming } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { PackageJsonSchema, resolveCloudflareConfig } from "../../public/manifest";
import { buildBackend } from "../../public/operations";

export const build = makeCicdCommand(
  "build",
  "validate package.json, write package.schema.json, discover and validate src/workers/*.ts + alchemy.run.ts, run Alchemy build/plan verification, and emit dist/alchemy-build.json",
  function* () {
    const osPlatform = yield* OSPlatform;
    const rootDir = yield* osPlatform.getCurrentDirectory();
    const packageJson = yield* buildPackageManifest({
      rootDir,
      schema: PackageJsonSchema,
      maybeJsonSchema: Option.none(),
    });
    const cloudflare = resolveCloudflareConfig(packageJson);
    const built = yield* withCiStepTiming(
      "build:alchemy",
      buildBackend({
        rootDir,
        packageName: packageJson.name,
        cloudflare,
        env: currentEnvironment(),
      }),
    );
    yield* Effect.log(`Verified ${built.workers.length} Worker(s) via ${built.mode} and wrote ${built.manifestPath}`);
  },
);
