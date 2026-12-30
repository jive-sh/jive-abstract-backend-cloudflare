import { Effect } from "effect";
import { OSPlatform, loadPackageJson, runLibraryHook, withCiStepTiming } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { PackageJsonSchema, resolveCloudflareConfig } from "../../public/manifest";
import { auditWranglerConfig } from "../../public/operations";

export const audit = makeCicdCommand(
  "audit",
  "type-check, test, lint, format-check, validate renovate.json, and audit Wrangler configuration for required fields and plaintext secrets",
  function* () {
    yield* runLibraryHook("audit");
    const osPlatform = yield* OSPlatform;
    const rootDir = yield* osPlatform.getCurrentDirectory();
    const packageJson = yield* loadPackageJson(PackageJsonSchema);
    const cloudflare = resolveCloudflareConfig(packageJson);
    const loaded = yield* withCiStepTiming("audit:wrangler", auditWranglerConfig(rootDir, cloudflare));
    yield* Effect.log(`Wrangler config validated for Worker "${loaded.config.name}" (${loaded.filePath})`);
  },
);
