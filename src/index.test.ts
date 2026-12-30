import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Formatter, Option, Schema } from "effect";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildTemplate } from "jive-abstract-abstraction";
import rootPackageJson from "../package.json";
import samplePackageJson from "./template/package.json";
import { PackageJsonSchema, auditWranglerConfig, computeBuildPlan, computeDeployPlan, planD1Migrations, resolveCloudflareConfig } from "./index";

const TEMPLATE_DIR = resolve(import.meta.dir, "template");

describe("jive-abstract-backend-cloudflare starter template", () => {
  test("sample package.json conforms to PackageJsonSchema and computes valid build/deploy plans", async () => {
    const decoded = Schema.decodeUnknownSync(PackageJsonSchema)(samplePackageJson);
    const cloudflare = resolveCloudflareConfig(decoded);

    const buildPlan = computeBuildPlan({ cloudflare, maybeContext: Option.none() });
    expect(buildPlan.tasks).toHaveLength(1);
    const maybeBuildTask = Option.fromUndefinedOr(buildPlan.tasks[0]);
    expect(Option.isSome(maybeBuildTask)).toBe(true);
    if (Option.isSome(maybeBuildTask)) {
      expect(maybeBuildTask.value.id).toBe("base");
    }

    const loaded = await Effect.runPromise(auditWranglerConfig(TEMPLATE_DIR, cloudflare).pipe(Effect.provide(BunFileSystem.layer)));
    expect(loaded.config.name).toBe("example-cloudflare-worker");

    const migrations = await Effect.runPromise(
      planD1Migrations({
        rootDir: TEMPLATE_DIR,
        wrangler: loaded.config,
        maybeD1Migrations: cloudflare.d1Migrations,
        maybeWranglerEnv: Option.none(),
      }).pipe(Effect.provide(BunFileSystem.layer)),
    );
    expect(migrations).toHaveLength(1);
    const maybeMigration = Option.fromUndefinedOr(migrations[0]);
    expect(Option.isSome(maybeMigration)).toBe(true);
    if (Option.isSome(maybeMigration)) {
      expect(maybeMigration.value.databaseName).toBe("example-cloudflare-worker-db");
    }

    const deployPlan = computeDeployPlan({
      cloudflare,
      wrangler: loaded.config,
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

  test("src/template/ builds cleanly into EJS template files via jive-abstract-abstraction", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "cf-template-build-"));
    try {
      cpSync(TEMPLATE_DIR, join(sandbox, "src", "template"), { recursive: true });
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
      expect(existsSync(join(sandbox, "dist", "base", "template", "wrangler.jsonc.ejs"))).toBe(true);
      const renderedWranglerTemplate = readFileSync(join(sandbox, "dist", "base", "template", "wrangler.jsonc.ejs"), "utf8");
      expect(renderedWranglerTemplate).toContain("<%= packageName %>");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
