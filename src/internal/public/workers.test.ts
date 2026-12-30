import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Option } from "effect";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverAndValidateWorkers,
  discoverWorkers,
  hasCloudflareVirtualModuleImport,
  isIgnoredWorkerFile,
  validateStackEntrypoint,
  workerImportsCloudflareVirtualModuleSync,
  workerSlugToLogicalId,
} from "./workers";

describe("src/workers/*.ts discovery and validation", () => {
  test("workerSlugToLogicalId converts kebab-case slugs to PascalCase", () => {
    expect(workerSlugToLogicalId("api")).toBe("Api");
    expect(workerSlugToLogicalId("email-sender")).toBe("EmailSender");
    expect(workerSlugToLogicalId("v2-edge-proxy")).toBe("V2EdgeProxy");
  });

  test("isIgnoredWorkerFile filters test, spec, and declaration files", () => {
    expect(isIgnoredWorkerFile("api.test.ts")).toBe(true);
    expect(isIgnoredWorkerFile("api.spec.ts")).toBe(true);
    expect(isIgnoredWorkerFile("env.d.ts")).toBe(true);
    expect(isIgnoredWorkerFile("api.ts")).toBe(false);
  });

  test("discovers valid workers and ignores nested dirs, non-.ts files, tests, and .d.ts files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-workers-discover-"));
    try {
      const workersDir = join(dir, "src", "workers");
      mkdirSync(join(workersDir, "nested"), { recursive: true });
      writeFileSync(join(workersDir, "api.ts"), "export default { fetch() { return new Response('ok'); } };\n");
      writeFileSync(
        join(workersDir, "cron-jobs.ts"),
        'import * as Cloudflare from "@alchemy.run/cloudflare";\nexport const CronJobs = Cloudflare.Worker("CronJobs", { main: import.meta.url });\n',
      );
      writeFileSync(join(workersDir, "api.test.ts"), "export const ignored = true;\n");
      writeFileSync(join(workersDir, "api.spec.ts"), "export const ignored = true;\n");
      writeFileSync(join(workersDir, "types.d.ts"), "export type Ignored = string;\n");
      writeFileSync(join(workersDir, "README.md"), "# ignored\n");
      writeFileSync(join(workersDir, "nested", "helper.ts"), "export const nested = true;\n");

      const validated = await Effect.runPromise(discoverAndValidateWorkers(dir).pipe(Effect.provide(BunFileSystem.layer)));
      expect(
        validated.map((worker) => ({
          name: worker.name,
          logicalId: worker.logicalId,
          exportKind: worker.exportKind,
        })),
      ).toEqual([
        { name: "api", logicalId: "Api", exportKind: "default" },
        {
          name: "cron-jobs",
          logicalId: "CronJobs",
          exportKind: "named-alchemy-worker",
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detects direct and transitive cloudflare:workers imports while ignoring type-only imports and cycles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-workers-virtual-"));
    try {
      const workersDir = join(dir, "src", "workers");
      mkdirSync(workersDir, { recursive: true });
      writeFileSync(join(dir, "src", "hub.ts"), 'import { DurableObject } from "cloudflare:workers";\nexport class SyncHub extends DurableObject {}\n');
      writeFileSync(join(dir, "src", "cycle-a.ts"), 'import { b } from "./cycle-b";\nexport const a = () => b;\n');
      writeFileSync(join(dir, "src", "cycle-b.ts"), 'import { a } from "./cycle-a";\nexport const b = () => a;\n');
      const directPath = join(workersDir, "direct.ts");
      writeFileSync(
        directPath,
        'import { DurableObject } from "cloudflare:workers";\nexport class DirectHub extends DurableObject {}\nexport default { fetch() { return new Response("ok"); } };\n',
      );
      const transitivePath = join(workersDir, "transitive.ts");
      writeFileSync(transitivePath, 'export { SyncHub } from "../hub";\nexport default { fetch() { return new Response("ok"); } };\n');
      const normalPath = join(workersDir, "normal.ts");
      writeFileSync(
        normalPath,
        'import type { WorkerEntrypoint } from "cloudflare:workers";\nimport { a } from "../cycle-a";\nexport default { fetch() { void a; return new Response("ok"); } };\n',
      );

      expect(workerImportsCloudflareVirtualModuleSync(directPath)).toBe(true);
      expect(workerImportsCloudflareVirtualModuleSync(transitivePath)).toBe(true);
      expect(workerImportsCloudflareVirtualModuleSync(normalPath)).toBe(false);

      const directCheck = await Effect.runPromise(hasCloudflareVirtualModuleImport('import { DurableObject } from "cloudflare:workers";', directPath));
      expect(directCheck).toBe(true);

      const validated = await Effect.runPromise(discoverAndValidateWorkers(dir).pipe(Effect.provide(BunFileSystem.layer)));
      expect(validated.map((w) => w.name)).toEqual(["direct", "normal", "transitive"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects invalid Worker filenames (uppercase, underscores, leading/double hyphens)", async () => {
    const invalidNames = ["MyWorker.ts", "api_v1.ts", "-leading.ts", "double--dash.ts"];
    for (const fileName of invalidNames) {
      const dir = mkdtempSync(join(tmpdir(), "cf-workers-invalid-"));
      try {
        const workersDir = join(dir, "src", "workers");
        mkdirSync(workersDir, { recursive: true });
        writeFileSync(join(workersDir, fileName), "export default { fetch() { return new Response('ok'); } };\n");
        const err = await Effect.runPromise(Effect.flip(discoverWorkers(dir).pipe(Effect.provide(BunFileSystem.layer))));
        expect(err).toContain("Invalid Worker entrypoint name");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("rejects Worker files with no default export and no named Cloudflare.Worker export", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-workers-noexport-"));
    try {
      const workersDir = join(dir, "src", "workers");
      mkdirSync(workersDir, { recursive: true });
      writeFileSync(join(workersDir, "api.ts"), "export function helper(): string { return 'not a worker'; }\n");
      const err = await Effect.runPromise(Effect.flip(discoverAndValidateWorkers(dir).pipe(Effect.provide(BunFileSystem.layer))));
      expect(err).toContain("does not export a Worker");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects missing or empty src/workers directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-workers-missing-"));
    try {
      const missingErr = await Effect.runPromise(Effect.flip(discoverWorkers(dir).pipe(Effect.provide(BunFileSystem.layer))));
      expect(missingErr).toContain("does not exist");

      mkdirSync(join(dir, "src", "workers"), { recursive: true });
      writeFileSync(join(dir, "src", "workers", "api.test.ts"), "export const testOnly = true;\n");
      const emptyErr = await Effect.runPromise(Effect.flip(discoverWorkers(dir).pipe(Effect.provide(BunFileSystem.layer))));
      expect(emptyErr).toContain("No Worker entrypoints found");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("validateStackEntrypoint validates alchemy.run.ts presence and default export", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-stack-entry-"));
    try {
      const missingErr = await Effect.runPromise(Effect.flip(validateStackEntrypoint(dir).pipe(Effect.provide(BunFileSystem.layer))));
      expect(missingErr).toContain("is missing");

      writeFileSync(join(dir, "alchemy.run.ts"), "export const notDefault = 1;\n");
      const noDefaultErr = await Effect.runPromise(Effect.flip(validateStackEntrypoint(dir).pipe(Effect.provide(BunFileSystem.layer))));
      expect(noDefaultErr).toContain("must have a default export");

      writeFileSync(join(dir, "custom.run.ts"), "export default { stackName: 'demo' };\n");
      const ok = await Effect.runPromise(validateStackEntrypoint(dir, Option.some("custom.run.ts")).pipe(Effect.provide(BunFileSystem.layer)));
      expect(ok.relativePath).toBe("custom.run.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
