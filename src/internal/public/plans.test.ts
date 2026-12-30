import { describe, expect, test } from "bun:test";
import { Effect, Option, Schema } from "effect";
import type { PipelineContext } from "jive-abstract-library";
import samplePackageJson from "../../template/package.json";
import {
  CloudflareConfigSchema,
  DEFAULT_CLOUDFLARE_CONFIG,
  DEFAULT_CLOUDFLARE_ENVIRONMENT_CONFIG,
  PackageJsonSchema,
  resolveCloudflareConfig,
  resolveDeploymentName,
  type CloudflareConfig,
} from "./manifest";
import { computeBuildPlan, computeDeployPlan, computeLegacyDeployPlan, resolveDeployStage, resolveWorkerUrl } from "./plans";

const MAIN_COMMIT_CONTEXT: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "edge-api" },
  sourceBranch: "main",
  sourceCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  event: { type: "COMMIT" },
};

const PR_CONTEXT: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "edge-api" },
  sourceBranch: "feat/alchemy",
  sourceCommitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" },
};

describe("PackageJsonSchema & deploymentName resolution", () => {
  test("decodes valid deploymentName and D1 readiness config and rejects invalid deploymentName", () => {
    const decoded = Schema.decodeUnknownSync(PackageJsonSchema)({
      ...samplePackageJson,
      name: "@jive-sh/skill-sync-service",
      jive: {
        cloudflare: {
          connection: "cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft",
          deploymentName: "jive-skill-sync",
          d1DatabaseId: "12345678-1234-1234-1234-123456789abc",
          d1ReadinessDatabaseIds: ["12345678-1234-1234-1234-123456789abc"],
          d1ReadinessTimeoutMs: 45_000,
          d1ReadinessIntervalMs: 1_500,
        },
      },
    });
    const cf = resolveCloudflareConfig(decoded);
    expect(cf.deploymentName).toEqual(Option.some("jive-skill-sync"));
    expect(cf.d1DatabaseId).toEqual(Option.some("12345678-1234-1234-1234-123456789abc"));
    expect(cf.d1ReadinessTimeoutMs).toEqual(Option.some(45_000));
    expect(cf.d1ReadinessIntervalMs).toEqual(Option.some(1_500));

    expect(() =>
      Schema.decodeUnknownSync(CloudflareConfigSchema)({
        deploymentName: "-Invalid_Name-",
      }),
    ).toThrow();
  });

  test("resolveDeploymentName prefers environment override > top-level deploymentName > packageName", () => {
    expect(
      resolveDeploymentName({
        packageName: "@jive-sh/skill-sync-service",
        cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
        environment: "Production",
      }),
    ).toBe("@jive-sh/skill-sync-service");

    expect(
      resolveDeploymentName({
        packageName: "@jive-sh/skill-sync-service",
        cloudflare: {
          ...DEFAULT_CLOUDFLARE_CONFIG,
          deploymentName: Option.some("jive-skill-sync"),
        },
        environment: "Production",
      }),
    ).toBe("jive-skill-sync");

    expect(
      resolveDeploymentName({
        packageName: "@jive-sh/skill-sync-service",
        cloudflare: {
          ...DEFAULT_CLOUDFLARE_CONFIG,
          deploymentName: Option.some("jive-skill-sync"),
          environments: Option.some({
            Staging: {
              ...DEFAULT_CLOUDFLARE_ENVIRONMENT_CONFIG,
              deploymentName: Option.some("jive-skill-sync-staging"),
            },
          }),
        },
        environment: "Staging",
      }),
    ).toBe("jive-skill-sync-staging");
  });
});

describe("computeBuildPlan", () => {
  test("returns a single base build task on ubuntu-latest by default", () => {
    expect(
      computeBuildPlan({
        cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
        maybeContext: Option.some(MAIN_COMMIT_CONTEXT),
      }),
    ).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });
  });

  test("honors custom runsOn and requiredSecrets", () => {
    const cloudflare: CloudflareConfig = {
      ...DEFAULT_CLOUDFLARE_CONFIG,
      runsOn: Option.some("ubuntu-24.04-arm"),
      requiredSecrets: Option.some(["NPM_TOKEN"]),
    };
    expect(computeBuildPlan({ cloudflare, maybeContext: Option.none() })).toEqual({
      tasks: [
        {
          id: "base",
          runsOn: "ubuntu-24.04-arm",
          requiredSecrets: ["NPM_TOKEN"],
        },
      ],
      ordering: "parallel",
    });
  });
});

describe("resolveDeployStage & resolveWorkerUrl", () => {
  test("resolves Alchemy stage from environment override, top-level config, or normalized environment name", () => {
    expect(
      resolveDeployStage({
        cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
        environment: "Production",
      }),
    ).toBe("production");
    expect(
      resolveDeployStage({
        cloudflare: {
          ...DEFAULT_CLOUDFLARE_CONFIG,
          stage: Option.some("prod"),
        },
        environment: "Production",
      }),
    ).toBe("prod");
    expect(
      resolveDeployStage({
        cloudflare: {
          ...DEFAULT_CLOUDFLARE_CONFIG,
          environments: Option.some({
            Staging: {
              ...DEFAULT_CLOUDFLARE_ENVIRONMENT_CONFIG,
              stage: Option.some("stg"),
            },
          }),
        },
        environment: "Staging",
      }),
    ).toBe("stg");
  });

  test("resolves URL with precedence: env url > top-level url > workers.dev fallback", () => {
    expect(
      resolveWorkerUrl({
        packageName: "@jive-sh/edge-api",
        cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
        environment: "Production",
      }),
    ).toBe("https://edge-api.workers.dev/");
    expect(
      resolveWorkerUrl({
        packageName: "edge-api",
        cloudflare: {
          ...DEFAULT_CLOUDFLARE_CONFIG,
          url: Option.some("https://api.jive.sh/"),
        },
        environment: "Production",
      }),
    ).toBe("https://api.jive.sh/");
    expect(
      resolveWorkerUrl({
        packageName: "edge-api",
        cloudflare: {
          ...DEFAULT_CLOUDFLARE_CONFIG,
          url: Option.some("https://api.jive.sh/"),
          environments: Option.some({
            Staging: {
              ...DEFAULT_CLOUDFLARE_ENVIRONMENT_CONFIG,
              url: Option.some("https://staging.api.jive.sh/"),
            },
          }),
        },
        environment: "Staging",
      }),
    ).toBe("https://staging.api.jive.sh/");
  });
});

describe("computeDeployPlan & computeLegacyDeployPlan", () => {
  test("deploys Production on main commits and skips pull requests", async () => {
    const mainPlan = computeDeployPlan({
      packageName: "edge-api",
      cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
      context: MAIN_COMMIT_CONTEXT,
    });
    expect(mainPlan).toEqual({
      tasks: [
        {
          name: "Deploy to Production",
          environment: "Production",
          url: "https://edge-api.workers.dev/",
          runsOn: "ubuntu-latest",
          requiredSecrets: [],
        },
      ],
      ordering: "sequential",
    });

    const prPlan = computeDeployPlan({
      packageName: "edge-api",
      cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
      context: PR_CONTEXT,
    });
    expect(prPlan).toEqual({ tasks: [], ordering: "sequential" });

    const legacyMatch = await Effect.runPromise(
      computeLegacyDeployPlan({
        packageName: "edge-api",
        cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
        context: MAIN_COMMIT_CONTEXT,
        environment: "Production",
      }),
    );
    expect(legacyMatch).toEqual({
      deploy: true,
      url: "https://edge-api.workers.dev/",
    });

    const legacySkip = await Effect.runPromise(
      computeLegacyDeployPlan({
        packageName: "edge-api",
        cloudflare: DEFAULT_CLOUDFLARE_CONFIG,
        context: MAIN_COMMIT_CONTEXT,
        environment: "Staging",
      }),
    );
    expect(legacySkip).toEqual({ deploy: false });
  });
});
