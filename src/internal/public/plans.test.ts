import { describe, expect, test } from "bun:test";
import { Effect, Option } from "effect";
import type { PipelineContext } from "jive-abstract-library";
import { DEFAULT_CLOUDFLARE_CONFIG, type CloudflareConfig } from "./manifest";
import { computeBuildPlan, computeDeployPlan, computeLegacyDeployPlan, resolveWorkerUrl } from "./plans";
import { parseWranglerConfigText } from "./wrangler";

const MAIN_COMMIT_CONTEXT: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "edge" },
  sourceBranch: "main",
  sourceCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  event: { type: "COMMIT" },
};

const PR_CONTEXT: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "edge" },
  sourceBranch: "feat/new-endpoint",
  sourceCommitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" },
};

describe("computeBuildPlan", () => {
  test("returns default base task on ubuntu-latest", () => {
    const plan = computeBuildPlan({
      cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
      maybeContext: Option.some(MAIN_COMMIT_CONTEXT),
    });
    expect(plan).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });
  });

  test("honors custom runsOn and requiredSecrets", () => {
    const cloudflare: CloudflareConfig = {
      ...DEFAULT_CLOUDFLARE_CONFIG,
      runsOn: Option.some(["self-hosted", "linux"]),
      requiredSecrets: Option.some(["CLOUDFLARE_API_TOKEN"]),
    };
    const plan = computeBuildPlan({ cloudflare, maybeContext: Option.none() });
    expect(plan).toEqual({
      tasks: [{ id: "base", runsOn: ["self-hosted", "linux"], requiredSecrets: ["CLOUDFLARE_API_TOKEN"] }],
      ordering: "parallel",
    });
  });
});

describe("resolveWorkerUrl & computeDeployPlan", () => {
  test("resolves custom_domain route URL and schedules Production on main commit", async () => {
    const wrangler = await Effect.runPromise(
      parseWranglerConfigText(
        `{
          "name": "jive-edge",
          "main": "src/index.ts",
          "compatibility_date": "2026-09-01",
          "routes": [{ "pattern": "edge.jive.sh", "custom_domain": true }]
        }`,
        "jsonc",
      ),
    );

    expect(resolveWorkerUrl({ cloudflare: DEFAULT_CLOUDFLARE_CONFIG, wrangler, environment: "Production" })).toBe("https://edge.jive.sh/");

    const plan = computeDeployPlan({
      cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
      wrangler,
      context: MAIN_COMMIT_CONTEXT,
    });
    expect(plan).toEqual({
      tasks: [
        {
          name: "Deploy to Production",
          environment: "Production",
          url: "https://edge.jive.sh/",
          runsOn: "ubuntu-latest",
          requiredSecrets: [],
        },
      ],
      ordering: "sequential",
    });
  });

  test("falls back to workers.dev when no routes or explicit url exist", async () => {
    const wrangler = await Effect.runPromise(
      parseWranglerConfigText(`{ "name": "jive-edge", "main": "src/index.ts", "compatibility_date": "2026-09-01" }`, "jsonc"),
    );
    expect(resolveWorkerUrl({ cloudflare: DEFAULT_CLOUDFLARE_CONFIG, wrangler, environment: "Production" })).toBe("https://jive-edge.workers.dev/");
  });

  test("returns empty tasks for pull requests and non-deploy branches", async () => {
    const wrangler = await Effect.runPromise(
      parseWranglerConfigText(`{ "name": "jive-edge", "main": "src/index.ts", "compatibility_date": "2026-09-01" }`, "jsonc"),
    );

    const prPlan = computeDeployPlan({ cloudflare: DEFAULT_CLOUDFLARE_CONFIG, wrangler, context: PR_CONTEXT });
    expect(prPlan).toEqual({ tasks: [], ordering: "sequential" });

    const featurePush = computeDeployPlan({
      cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
      wrangler,
      context: { ...MAIN_COMMIT_CONTEXT, sourceBranch: "dev" },
    });
    expect(featurePush).toEqual({ tasks: [], ordering: "sequential" });
  });

  test("supports custom deployBranches, per-environment URLs, and legacy deploy-plan", async () => {
    const wrangler = await Effect.runPromise(
      parseWranglerConfigText(`{ "name": "jive-edge", "main": "src/index.ts", "compatibility_date": "2026-09-01" }`, "jsonc"),
    );
    const cloudflare: CloudflareConfig = {
      ...DEFAULT_CLOUDFLARE_CONFIG,
      deployBranches: Option.some({ main: ["Staging", "Production"] }),
      environments: Option.some({
        Staging: {
          url: Option.some("https://staging.edge.jive.sh/"),
          wranglerEnv: Option.some("staging"),
          connection: Option.none(),
          requiredSecrets: Option.some(["STAGING_EXTRA"]),
        },
        Production: {
          url: Option.some("https://edge.jive.sh/"),
          wranglerEnv: Option.none(),
          connection: Option.none(),
          requiredSecrets: Option.none(),
        },
      }),
    };

    const unified = computeDeployPlan({ cloudflare, wrangler, context: MAIN_COMMIT_CONTEXT });
    expect(unified.tasks).toEqual([
      {
        name: "Deploy to Staging",
        environment: "Staging",
        url: "https://staging.edge.jive.sh/",
        runsOn: "ubuntu-latest",
        requiredSecrets: ["STAGING_EXTRA"],
      },
      {
        name: "Deploy to Production",
        environment: "Production",
        url: "https://edge.jive.sh/",
        runsOn: "ubuntu-latest",
        requiredSecrets: [],
      },
    ]);

    const legacyMatch = await Effect.runPromise(computeLegacyDeployPlan({ cloudflare, wrangler, context: MAIN_COMMIT_CONTEXT, environment: "Staging" }));
    expect(legacyMatch).toEqual({ deploy: true, url: "https://staging.edge.jive.sh/" });

    const legacyMiss = await Effect.runPromise(computeLegacyDeployPlan({ cloudflare, wrangler, context: PR_CONTEXT, environment: "Production" }));
    expect(legacyMiss).toEqual({ deploy: false });
  });
});
