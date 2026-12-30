import { describe, expect, test } from "bun:test";
import { Option, Record, Schema } from "effect";
import { BuildPlan, DeployPlan, UnifiedDeployPlan, currentEnvironment, type PipelineContext } from "jive-abstract-library";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
  const baseEnv = Record.remove(Record.remove(currentEnvironment(), "JIVE_PIPELINE_CONTEXT"), "JIVE_DEPLOY_ENVIRONMENT");
  const env: Readonly<Record<string, string>> = {
    ...baseEnv,
    JIVE_CI_TELEMETRY_DISABLED: "1",
    ...extraEnv,
  };
  const proc = Bun.spawnSync(["bun", CLI_ENTRYPOINT, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: Option.getOrElse(Option.fromNullOr(proc.exitCode), () => -1),
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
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
      expect(legacyPlan).toEqual({ deploy: true, url: "https://example-cloudflare-worker.workers.dev/" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cicd upload-artifacts validates presence of dist/ bundle", () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-cli-test-"));
    try {
      cpSync(TEMPLATE_DIR, dir, { recursive: true });

      const missingRes = runCli(["cicd", "upload-artifacts"], dir, {
        JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_CONTEXT),
      });
      expect(missingRes.exitCode).toBe(1);
      expect(missingRes.stderr).toContain("is missing");

      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(join(dir, "dist", "index.js"), "export default { fetch() { return new Response('ok'); } };\n");

      const okRes = runCli(["cicd", "upload-artifacts"], dir, {
        JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_CONTEXT),
      });
      expect(okRes.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
