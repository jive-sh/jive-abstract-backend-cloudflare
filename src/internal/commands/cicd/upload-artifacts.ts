import { Effect } from "effect";
import { OSPlatform, loadPackageJson, withCiStepTiming } from "jive-abstract-library";
import { makePipelineCommand } from "../../common/command";
import { PackageJsonSchema, resolveCloudflareConfig } from "../../public/manifest";
import { verifyBuildArtifacts } from "../../public/operations";

export const uploadArtifacts = makePipelineCommand(
  "upload-artifacts",
  "verify that the Alchemy build manifest in dist/ is present and valid before deployment",
  function* (context) {
    const osPlatform = yield* OSPlatform;
    const rootDir = yield* osPlatform.getCurrentDirectory();
    const packageJson = yield* loadPackageJson(PackageJsonSchema);
    const cloudflare = resolveCloudflareConfig(packageJson);
    const verified = yield* withCiStepTiming("upload-artifacts:verify", verifyBuildArtifacts({ rootDir, cloudflare }));
    yield* Effect.log(
      `Verified ${verified.fileCount} built artifact file(s) and manifest (${verified.manifest.workers.length} worker(s)) in ${verified.distDir} for ${context.repository.owner}/${context.repository.name}`,
    );
  },
);
