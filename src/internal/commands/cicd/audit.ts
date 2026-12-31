import { BunFileSystem } from "@effect/platform-bun";
import { Effect, type FileSystem, Option } from "effect";
import { AuditBuildTargetMode, AuditPhaseTrigger, BaseAuditMode, defineAuditCommand, loadPackageJsonIn, type AuditPhase } from "jive-abstract-library";
import { ABSTRACT_PACKAGE_NAME } from "../../common/constants";
import { PackageJsonSchema, resolveCloudflareConfig } from "../../public/manifest";
import { auditBackend } from "../../public/operations";

/**
 * Reusable `AuditPhase` that validates `alchemy.run.ts`, discovers & validates `src/workers/*.ts`,
 * and audits backend sources for hardcoded plaintext secrets.
 */
export const backendAuditPhase: AuditPhase<FileSystem.FileSystem> = {
  id: "cloudflare-backend",
  timingStep: "audit:alchemy",
  trigger: AuditPhaseTrigger.Always(),
  run: ({ context }) =>
    Effect.gen(function* () {
      const packageJson = yield* loadPackageJsonIn({ rootDir: context.rootDir, schema: PackageJsonSchema });
      const cloudflare = resolveCloudflareConfig(packageJson);
      const audited = yield* auditBackend(context.rootDir, cloudflare);
      const workerNames = audited.workers.map((worker) => worker.name).join(", ");
      yield* Effect.log(`Alchemy backend audit passed (${audited.stackEntrypoint.relativePath}; ${audited.workers.length} worker(s): ${workerNames})`);
    }),
};

export const audit = defineAuditCommand({
  abstraction: ABSTRACT_PACKAGE_NAME,
  description:
    "validate package.json and package.schema.json, run jive-abstract-library's audit (type-check, affected tests, lint, format-check, renovate.json), validate src/workers/*.ts + alchemy.run.ts, and audit for hardcoded plaintext secrets",
  layer: BunFileSystem.layer,
  maybeManifest: Option.some({
    schema: PackageJsonSchema,
    maybeJsonSchema: Option.none(),
    validate: () => Effect.void,
  }),
  globalInputMatchers: [],
  lintExtensions: [],
  phases: [backendAuditPhase],
  buildTargetMode: AuditBuildTargetMode.LibraryDefault(),
  baseAuditMode: BaseAuditMode.DelegateToLibraryCli(),
});
