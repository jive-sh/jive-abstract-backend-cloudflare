import { BunFileSystem } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Effect, Formatter, Option, Record, Schema, pipe } from "effect";
import { BuildPlan, DeployPlan, UnifiedDeployPlan, auditPackageManifest, currentEnvironment, type PipelineContext } from "jive-abstract-library";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import rootPackageJson from "../../../../package.json";
import { PackageJsonSchema } from "../../public/manifest";
import { BUILD_MANIFEST_FILE } from "../../public/operations";
import { backendAuditPhase } from "./audit";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const CLI_ENTRYPOINT = resolve(import.meta.dir, "../../../entrypoints/jive-backend-cloudflare.ts");
const TEMPLATE_DIR = resolve(import.meta.dir, "../../../template");

const MAIN_CONTEXT: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "example-cloudflare-worker" },
  sourceBranch: "main",
  sourceCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  event: { type: "COMMIT" },
};

const PR_CONTEXT: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "example-cloudflare-worker" },
  sourceBranch: "feat/demo",
  sourceCommitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  event: { type: "PULL_REQUEST", id: "7", destinationBranch: "main" },
};

function runCli(args: ReadonlyArray<string>, cwd: string, extraEnv: Readonly<Record<string, string>> = {}) {
  const baseEnv = pipe(
    currentEnvironment(),
    Record.remove("JIVE_PIPELINE_CONTEXT"),
    Record.remove("JIVE_DEPLOY_ENVIRONMENT"),
    Record.remove("JIVE_DELEGATED_AUDIT"),
    Record.remove("JIVE_AUDIT_FULL"),
    Record.remove("JIVE_AUDIT_BASE"),
  );
  const env: Readonly<Record<string, string>> = {
    ...baseEnv,
    JIVE_CI_TELEMETRY_DISABLED: "1",
    ...extraEnv,
  };
  const proc = Bun.spawnSync(["bun", CLI_ENTRYPOINT, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: Option.getOrElse(Option.fromNullOr(proc.exitCode), () => -1),
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function linkTemplateNodeModules(dir: string): void {
  const nodeModulesDir = join(dir, "node_modules");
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
}

describe("jive-backend-cloudflare CLI CI/CD hooks", () => {
  test("cicd build-plan prints valid BuildPlan JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-cli-test-"));
    try {
      cpSync(TEMPLATE_DIR, dir, { recursive: true });
      const res = runCli(["cicd", "build-plan"], dir, {
        JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_CONTEXT),
      });
      expect(res.exitCode).toBe(0);
      const parsed: unknown = JSON.parse(res.stdout);
      const decoded = Schema.decodeUnknownSync(BuildPlan)(parsed);
      expect(decoded).toEqual({
        tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
        ordering: "parallel",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cicd deploy-plan prints UnifiedDeployPlan JSON for main commit, PR, and legacy JIVE_DEPLOY_ENVIRONMENT", () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-cli-test-"));
    try {
      cpSync(TEMPLATE_DIR, dir, { recursive: true });

      const mainRes = runCli(["cicd", "deploy-plan"], dir, {
        JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_CONTEXT),
      });
      expect(mainRes.exitCode).toBe(0);
      const mainPlan = Schema.decodeUnknownSync(UnifiedDeployPlan)(JSON.parse(mainRes.stdout));
      expect(mainPlan.tasks).toHaveLength(1);

      const prRes = runCli(["cicd", "deploy-plan"], dir, {
        JIVE_PIPELINE_CONTEXT: JSON.stringify(PR_CONTEXT),
      });
      expect(prRes.exitCode).toBe(0);
      const prPlan = Schema.decodeUnknownSync(UnifiedDeployPlan)(JSON.parse(prRes.stdout));
      expect(prPlan.tasks).toEqual([]);

      const legacyRes = runCli(["cicd", "deploy-plan"], dir, {
        JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_CONTEXT),
        JIVE_DEPLOY_ENVIRONMENT: "Production",
      });
      expect(legacyRes.exitCode).toBe(0);
      const legacyPlan = Schema.decodeUnknownSync(DeployPlan)(JSON.parse(legacyRes.stdout));
      expect(legacyPlan).toEqual({
        deploy: true,
        url: "https://example-cloudflare-worker.workers.dev/",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("cicd upload-artifacts validates presence of dist/alchemy-build.json manifest", () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-cli-test-"));
    try {
      cpSync(TEMPLATE_DIR, dir, { recursive: true });

      const missingRes = runCli(["cicd", "upload-artifacts"], dir, {
        JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_CONTEXT),
      });
      expect(missingRes.exitCode).toBe(1);
      expect(missingRes.stderr).toContain("is missing");

      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(
        join(dir, "dist", BUILD_MANIFEST_FILE),
        JSON.stringify({
          schemaVersion: 1,
          packageName: "example-cloudflare-worker",
          stackEntrypoint: "alchemy.run.ts",
          stage: "ci",
          mode: "offline-plan",
          workers: [
            {
              name: "api",
              logicalId: "Api",
              relativePath: "src/workers/api.ts",
              exportKind: "default",
            },
          ],
        }),
      );

      const okRes = runCli(["cicd", "upload-artifacts"], dir, {
        JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_CONTEXT),
      });
      expect(okRes.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cicd build runs offline Alchemy verification on the starter template and writes dist/alchemy-build.json and package.schema.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-cli-build-test-"));
    try {
      cpSync(TEMPLATE_DIR, dir, { recursive: true });
      linkTemplateNodeModules(dir);

      const cleanEnv = Record.remove(Record.remove(currentEnvironment(), "CLOUDFLARE_API_TOKEN"), "CLOUDFLARE_ACCOUNT_ID");
      const proc = Bun.spawnSync(["bun", CLI_ENTRYPOINT, "cicd", "build"], {
        cwd: dir,
        env: { ...cleanEnv, JIVE_CI_TELEMETRY_DISABLED: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = Option.getOrElse(Option.fromNullOr(proc.exitCode), () => -1);
      const output = `${new TextDecoder().decode(proc.stdout)}\n${new TextDecoder().decode(proc.stderr)}`.trim();
      expect(exitCode, output).toBe(0);
      expect(existsSync(join(dir, "dist", BUILD_MANIFEST_FILE))).toBe(true);
      expect(existsSync(join(dir, "package.schema.json"))).toBe(true);
      expect(readFileSync(join(dir, "package.schema.json"), "utf8")).toContain('"cloudflare"');
      const manifestCheck = auditPackageManifest({ rootDir: dir, schema: PackageJsonSchema, maybeJsonSchema: Option.none() });
      await Effect.runPromise(Effect.provide(manifestCheck, BunFileSystem.layer));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("cicd audit fails fast when package.schema.json is missing, stale, or $schema does not match ./package.schema.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-cli-audit-schema-test-"));
    try {
      cpSync(TEMPLATE_DIR, dir, { recursive: true });

      const missingRes = runCli(["cicd", "audit"], dir);
      expect(missingRes.exitCode).toBe(1);
      expect(missingRes.stderr).toContain("package.schema.json is missing");

      writeFileSync(join(dir, "package.schema.json"), "{}\n");
      const staleRes = runCli(["cicd", "audit"], dir);
      expect(staleRes.exitCode).toBe(1);
      expect(staleRes.stderr).toContain("package.schema.json is out of date");

      const manifestPath = join(dir, "package.json");
      const manifestText = readFileSync(manifestPath, "utf8").replace('"./package.schema.json"', '"./other.schema.json"');
      writeFileSync(manifestPath, manifestText);
      const wrongSchemaRef = runCli(["cicd", "audit"], dir);
      expect(wrongSchemaRef.exitCode).toBe(1);
      expect(wrongSchemaRef.stderr).toContain('must declare "$schema": "./package.schema.json"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cicd audit passes on a built starter template and enforces backendAuditPhase for plaintext secrets", () => {
    expect(backendAuditPhase.id).toBe("cloudflare-backend");
    expect(backendAuditPhase.timingStep).toBe("audit:alchemy");
    expect(backendAuditPhase.trigger._tag).toBe("Always");

    const dir = mkdtempSync(join(tmpdir(), "cf-cli-audit-test-"));
    try {
      cpSync(TEMPLATE_DIR, dir, { recursive: true });
      linkTemplateNodeModules(dir);

      const gitInit = Bun.spawnSync(["git", "init", "--quiet", "."], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const gitExitCode = Option.getOrElse(Option.fromNullOr(gitInit.exitCode), () => -1);
      expect(gitExitCode).toBe(0);

      const cleanEnv = Record.remove(Record.remove(currentEnvironment(), "CLOUDFLARE_API_TOKEN"), "CLOUDFLARE_ACCOUNT_ID");
      const built = Bun.spawnSync(["bun", CLI_ENTRYPOINT, "cicd", "build"], {
        cwd: dir,
        env: { ...cleanEnv, JIVE_CI_TELEMETRY_DISABLED: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const buildExitCode = Option.getOrElse(Option.fromNullOr(built.exitCode), () => -1);
      const buildOutput = `${new TextDecoder().decode(built.stdout)}\n${new TextDecoder().decode(built.stderr)}`.trim();
      expect(buildExitCode, buildOutput).toBe(0);

      const passed = runCli(["cicd", "audit", "--all"], dir);
      expect(passed.exitCode, `${passed.stdout}\n${passed.stderr}`).toBe(0);

      const workerPath = join(dir, "src", "workers", "api.ts");
      writeFileSync(workerPath, `${readFileSync(workerPath, "utf8")}\nexport const API_TOKEN = "super-secret-live-token-123456";\n`);
      const failed = runCli(["cicd", "audit", "--all"], dir);
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr).toContain("Plaintext secret(s) detected");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
