import { Effect } from "effect";
import { OSPlatform, loadPackageJson, runLibraryHook, withCiStepTiming } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { PackageJsonSchema, resolveCloudflareConfig } from "../../public/manifest";
import { auditBackend } from "../../public/operations";

export const audit = makeCicdCommand(
  "audit",
  "type-check, test, lint, format-check, validate renovate.json, validate src/workers/*.ts + alchemy.run.ts, and audit for hardcoded plaintext secrets",
  function* () {
    yield* runLibraryHook("audit");
    const osPlatform = yield* OSPlatform;
    const rootDir = yield* osPlatform.getCurrentDirectory();
    const packageJson = yield* loadPackageJson(PackageJsonSchema);
    const cloudflare = resolveCloudflareConfig(packageJson);
    const audited = yield* withCiStepTiming("audit:alchemy", auditBackend(rootDir, cloudflare));
    const workerNames = audited.workers.map((worker) => worker.name).join(", ");
    yield* Effect.log(`Alchemy backend audit passed (${audited.stackEntrypoint.relativePath}; ${audited.workers.length} worker(s): ${workerNames})`);
  },
);
