import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Formatter, Option, Schema } from "effect";
import { buildTemplate } from "jive-abstract-abstraction";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import rootPackageJson from "../package.json";
import samplePackageJson from "./template/package.json";
import { PackageJsonSchema, auditBackend, computeBuildPlan, computeDeployPlan, resolveCloudflareConfig } from "./index";

const REPO_ROOT = resolve(import.meta.dir, "..");
const TEMPLATE_DIR = resolve(import.meta.dir, "template");

describe("jive-abstract-backend-cloudflare starter template", () => {
  test("sample package.json conforms to PackageJsonSchema, audits cleanly, and computes valid build/deploy plans", async () => {
    const decoded = Schema.decodeUnknownSync(PackageJsonSchema)(samplePackageJson);
    const cloudflare = resolveCloudflareConfig(decoded);

    const buildPlan = computeBuildPlan({
      cloudflare,
      maybeContext: Option.none(),
    });
    expect(buildPlan.tasks).toHaveLength(1);
    const maybeBuildTask = Option.fromUndefinedOr(buildPlan.tasks[0]);
    expect(Option.isSome(maybeBuildTask)).toBe(true);
    if (Option.isSome(maybeBuildTask)) {
      expect(maybeBuildTask.value.id).toBe("base");
    }

    const audited = await Effect.runPromise(auditBackend(TEMPLATE_DIR, cloudflare).pipe(Effect.provide(BunFileSystem.layer)));
    expect(audited.stackEntrypoint.relativePath).toBe("alchemy.run.ts");
    expect(
      audited.workers.map((worker) => ({
        name: worker.name,
        logicalId: worker.logicalId,
        relativePath: worker.relativePath,
      })),
    ).toEqual([{ name: "api", logicalId: "Api", relativePath: "src/workers/api.ts" }]);

    const deployPlan = computeDeployPlan({
      packageName: decoded.name,
      cloudflare,
      context: {
        provider: "Github",
        repository: { owner: "jive-sh", name: "example-cloudflare-worker" },
        sourceBranch: "main",
        sourceCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        event: { type: "COMMIT" },
      },
    });
    expect(deployPlan.tasks).toHaveLength(1);
    const maybeDeployTask = Option.fromUndefinedOr(deployPlan.tasks[0]);
    expect(Option.isSome(maybeDeployTask)).toBe(true);
    if (Option.isSome(maybeDeployTask)) {
      expect(maybeDeployTask.value.environment).toBe("Production");
      expect(maybeDeployTask.value.url).toBe("https://example-cloudflare-worker.workers.dev/");
    }
  });

  test("starter template type-checks and runs its unit tests cleanly against this abstract", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "cf-template-typecheck-"));
    try {
      cpSync(TEMPLATE_DIR, sandbox, { recursive: true });
      const nodeModulesDir = join(sandbox, "node_modules");
      mkdirSync(nodeModulesDir, { recursive: true });

      const repoNodeModules = join(REPO_ROOT, "node_modules");
      for (const entry of readdirSync(repoNodeModules)) {
        if (entry === rootPackageJson.name) continue;
        symlinkSync(join(repoNodeModules, entry), join(nodeModulesDir, entry));
      }

      const selfPkgDir = join(nodeModulesDir, rootPackageJson.name);
      mkdirSync(selfPkgDir, { recursive: true });
      writeFileSync(
        join(selfPkgDir, "package.json"),
        `${Formatter.formatJson(
          {
            name: rootPackageJson.name,
            version: rootPackageJson.version,
            type: "module",
            types: "./src/index.ts",
            exports: {
              ".": { types: "./src/index.ts", import: "./src/index.ts" },
              "./tsconfig.json": "./tsconfig.json",
            },
          },
          { space: 2 },
        )}\n`,
      );
      symlinkSync(join(REPO_ROOT, "src"), join(selfPkgDir, "src"));
      symlinkSync(join(REPO_ROOT, "tsconfig.json"), join(selfPkgDir, "tsconfig.json"));

      const tscResult = Bun.spawnSync(["bun", join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc"), "--noEmit"], {
        cwd: sandbox,
        stdout: "pipe",
        stderr: "pipe",
      });
      const tscOutput = `${new TextDecoder().decode(tscResult.stdout)}\n${new TextDecoder().decode(tscResult.stderr)}`.trim();
      const tscExitCode = Option.getOrElse(Option.fromNullOr(tscResult.exitCode), () => -1);
      expect(tscExitCode, tscOutput).toBe(0);

      const testResult = Bun.spawnSync(["bun", "test"], {
        cwd: sandbox,
        stdout: "pipe",
        stderr: "pipe",
      });
      const testOutput = `${new TextDecoder().decode(testResult.stdout)}\n${new TextDecoder().decode(testResult.stderr)}`.trim();
      const testExitCode = Option.getOrElse(Option.fromNullOr(testResult.exitCode), () => -1);
      expect(testExitCode, testOutput).toBe(0);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 60_000);

  test("src/template/ builds cleanly into EJS template files via jive-abstract-abstraction", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "cf-template-build-"));
    try {
      cpSync(TEMPLATE_DIR, join(sandbox, "src", "template"), {
        recursive: true,
      });
      mkdirSync(join(sandbox, "dist", "base"), { recursive: true });
      writeFileSync(
        join(sandbox, "dist", "base", "package.json"),
        `${Formatter.formatJson({ name: rootPackageJson.name, version: rootPackageJson.version, files: ["dist"], jive: {} }, { space: 2 })}\n`,
      );

      const built = await Effect.runPromise(
        buildTemplate({ rootDir: sandbox, abstract: rootPackageJson.jive.abstract }, Option.none()).pipe(Effect.provide(BunFileSystem.layer)),
      );
      expect(built.skipped).toBe(false);
      expect(built.fileCount).toBeGreaterThanOrEqual(9);
      expect(existsSync(join(sandbox, "dist", "base", "template", "alchemy.run.ts.ejs"))).toBe(true);
      expect(existsSync(join(sandbox, "dist", "base", "template", "src", "workers", "api.ts.ejs"))).toBe(true);
      const renderedAlchemy = readFileSync(join(sandbox, "dist", "base", "template", "alchemy.run.ts.ejs"), "utf8");
      expect(renderedAlchemy).toContain("<%= packageName %>");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
