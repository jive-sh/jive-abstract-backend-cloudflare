import { Effect } from "effect";
import { OSPlatform, loadPackageJson, withCiStepTiming } from "jive-abstract-library";
import { makePipelineCommand } from "../../common/command";
import { PackageJsonSchema, resolveCloudflareConfig } from "../../public/manifest";
import { verifyDistArtifacts } from "../../public/operations";

export const uploadArtifacts = makePipelineCommand(
  "upload-artifacts",
  "verify that the built Worker bundle in dist/ is present before deployment",
  function* (context) {
    const osPlatform = yield* OSPlatform;
    const rootDir = yield* osPlatform.getCurrentDirectory();
    const packageJson = yield* loadPackageJson(PackageJsonSchema);
    const cloudflare = resolveCloudflareConfig(packageJson);
    const verified = yield* withCiStepTiming("upload-artifacts:verify", verifyDistArtifacts({ rootDir, cloudflare }));
    yield* Effect.log(
      `Verified ${verified.fileCount} built artifact file(s) in ${verified.distDir} for ${context.repository.owner}/${context.repository.name}`,
    );
  },
);
