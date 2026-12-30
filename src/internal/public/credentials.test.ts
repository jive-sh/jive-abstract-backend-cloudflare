import { describe, expect, test } from "bun:test";
import { Effect, Option, Record } from "effect";
import {
  ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV,
  ACTIONS_ID_TOKEN_REQUEST_URL_ENV,
  ALCHEMY_STAGE_ENV,
  CLOUDFLARE_ACCOUNT_ID_ENV,
  CLOUDFLARE_API_TOKEN_ENV,
  JIVE_CLOUDFLARE_D1_READINESS_IDS_ENV,
  buildAlchemyDeployEnv,
  hasEnvironmentCloudflareCredentials,
  parseD1ReadinessDatabaseIdsEnv,
  resolveCloudflareCredentials,
  waitForD1Access,
  type HttpFetch,
} from "./credentials";

const VALID_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const VALID_D1_ID = "12345678-1234-1234-1234-123456789abc";

const unusedFetch: HttpFetch = async () => {
  throw new Error("live fetch must never run in unit tests");
};

describe("Cloudflare credential resolution for Alchemy", () => {
  test("uses CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID directly when both are present", async () => {
    const env = {
      [CLOUDFLARE_API_TOKEN_ENV]: "cf-token-123",
      [CLOUDFLARE_ACCOUNT_ID_ENV]: VALID_ACCOUNT_ID,
    };
    expect(hasEnvironmentCloudflareCredentials(env)).toBe(true);

    const creds = await Effect.runPromise(
      resolveCloudflareCredentials({
        organization: "jive-sh",
        stackName: "edge-api",
        maybeDeploymentName: Option.none(),
        maybeConnection: Option.none(),
        environment: env,
        fetchFn: unusedFetch,
        now: () => 1_000,
      }),
    );
    expect(creds).toEqual({
      accountId: VALID_ACCOUNT_ID,
      apiToken: "cf-token-123",
      source: "environment",
      maybeExpiresAt: Option.none(),
    });
  });

  test("fails cleanly when only one of CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is set", async () => {
    const err1 = await Effect.runPromise(
      Effect.flip(
        resolveCloudflareCredentials({
          organization: "jive-sh",
          stackName: "edge-api",
          maybeDeploymentName: Option.none(),
          maybeConnection: Option.none(),
          environment: { [CLOUDFLARE_API_TOKEN_ENV]: "cf-token-123" },
          fetchFn: unusedFetch,
          now: () => 1_000,
        }),
      ),
    );
    expect(err1).toContain(CLOUDFLARE_ACCOUNT_ID_ENV);

    const err2 = await Effect.runPromise(
      Effect.flip(
        resolveCloudflareCredentials({
          organization: "jive-sh",
          stackName: "edge-api",
          maybeDeploymentName: Option.none(),
          maybeConnection: Option.none(),
          environment: { [CLOUDFLARE_ACCOUNT_ID_ENV]: VALID_ACCOUNT_ID },
          fetchFn: unusedFetch,
          now: () => 1_000,
        }),
      ),
    );
    expect(err2).toContain(CLOUDFLARE_API_TOKEN_ENV);
  });

  test("issues short-lived credentials through Jive OIDC using stackName by default and maybeDeploymentName when overridden", async () => {
    const issuePayloads: Array<unknown> = [];
    const mockFetch: HttpFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("https://oidc.invalid/token")) return Response.json({ value: "gh-oidc-jwt" });
      if (url === "https://api.jive.sh/api/query")
        return Response.json({
          status: "success",
          value: "https://jive-sh.convex.cloud",
        });
      if (url === "https://jive-sh.convex.site/ci/connectors/issue") {
        const maybeBody = Option.fromNullishOr(init.body);
        if (Option.isSome(maybeBody) && typeof maybeBody.value === "string") {
          issuePayloads.push(JSON.parse(maybeBody.value));
        }
        return Response.json({
          status: "issued",
          expiresAt: 120_000,
          variables: {
            CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
            CLOUDFLARE_API_TOKEN: "oidc-issued-token",
          },
        });
      }
      return new Response("unexpected", { status: 500 });
    };

    const defaultCreds = await Effect.runPromise(
      resolveCloudflareCredentials({
        organization: "jive-sh",
        stackName: "edge-api",
        maybeDeploymentName: Option.none(),
        maybeConnection: Option.some("cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft"),
        environment: {
          [ACTIONS_ID_TOKEN_REQUEST_URL_ENV]: "https://oidc.invalid/token",
          [ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV]: "actions-secret",
        },
        fetchFn: mockFetch,
        now: () => 10_000,
      }),
    );
    expect(defaultCreds).toEqual({
      accountId: VALID_ACCOUNT_ID,
      apiToken: "oidc-issued-token",
      source: "jive-oidc",
      maybeExpiresAt: Option.some(120_000),
    });

    await Effect.runPromise(
      resolveCloudflareCredentials({
        organization: "jive-sh",
        stackName: "@jive-sh/skill-sync-service",
        maybeDeploymentName: Option.some("jive-skill-sync"),
        maybeConnection: Option.some("cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft"),
        environment: {
          [ACTIONS_ID_TOKEN_REQUEST_URL_ENV]: "https://oidc.invalid/token",
          [ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV]: "actions-secret",
        },
        fetchFn: mockFetch,
        now: () => 10_000,
      }),
    );

    expect(issuePayloads).toEqual([
      {
        connection: "cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft",
        grant: {
          resourceType: "deployment",
          instance: "edge-api",
          permission: "deploy",
        },
      },
      {
        connection: "cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft",
        grant: {
          resourceType: "deployment",
          instance: "jive-skill-sync",
          permission: "deploy",
        },
      },
    ]);
  });

  test("fails when Jive refuses issuance or returns an already-expired credential", async () => {
    const refusingFetch: HttpFetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("https://oidc.invalid/token")) return Response.json({ value: "gh-oidc-jwt" });
      if (url === "https://api.jive.sh/api/query")
        return Response.json({
          status: "success",
          value: "https://jive-sh.convex.cloud",
        });
      return Response.json({
        status: "refused",
        reason: "branch not permitted",
      });
    };

    const refusedErr = await Effect.runPromise(
      Effect.flip(
        resolveCloudflareCredentials({
          organization: "jive-sh",
          stackName: "@jive-sh/skill-sync-service",
          maybeDeploymentName: Option.some("jive-skill-sync"),
          maybeConnection: Option.some("cloudflare:abc123"),
          environment: {
            [ACTIONS_ID_TOKEN_REQUEST_URL_ENV]: "https://oidc.invalid/token",
            [ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV]: "actions-secret",
          },
          fetchFn: refusingFetch,
          now: () => 10_000,
        }),
      ),
    );
    expect(refusedErr).toContain("refused");
    expect(refusedErr).toContain("jive-skill-sync");
    expect(refusedErr).toContain("branch not permitted");
  });

  test("buildAlchemyDeployEnv strips GitHub OIDC env vars and injects Cloudflare + CI + ALCHEMY_STAGE", () => {
    const childEnv = buildAlchemyDeployEnv(
      {
        PATH: "/usr/bin",
        [ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV]: "strip-me",
        [ACTIONS_ID_TOKEN_REQUEST_URL_ENV]: "https://strip-me.invalid",
      },
      {
        accountId: VALID_ACCOUNT_ID,
        apiToken: "cf-deploy-token",
        source: "jive-oidc",
        maybeExpiresAt: Option.some(99_999),
      },
      "prod",
    );

    expect(Record.get(childEnv, ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV)).toEqual(Option.none());
    expect(Record.get(childEnv, ACTIONS_ID_TOKEN_REQUEST_URL_ENV)).toEqual(Option.none());
    expect(Record.get(childEnv, CLOUDFLARE_ACCOUNT_ID_ENV)).toEqual(Option.some(VALID_ACCOUNT_ID));
    expect(Record.get(childEnv, CLOUDFLARE_API_TOKEN_ENV)).toEqual(Option.some("cf-deploy-token"));
    expect(Record.get(childEnv, ALCHEMY_STAGE_ENV)).toEqual(Option.some("prod"));
    expect(Record.get(childEnv, "CI")).toEqual(Option.some("true"));
  });
});

describe("waitForD1Access & parseD1ReadinessDatabaseIdsEnv", () => {
  test("polls D1 SELECT 1 with Bearer token and succeeds after transient HTTP 403 responses", async () => {
    let attempts = 0;
    let currentTime = 1_000;
    const sleeps: Array<number> = [];
    const seenRequests: Array<{
      readonly url: string;
      readonly method: string;
      readonly body: string;
    }> = [];

    const mockFetch: HttpFetch = async (input, init) => {
      attempts += 1;
      const url = typeof input === "string" ? input : input.toString();
      seenRequests.push({
        url,
        method: Option.getOrElse(Option.fromUndefinedOr(init.method), () => ""),
        body: Option.match(Option.fromNullishOr(init.body), {
          onNone: () => "",
          onSome: (body) => (typeof body === "string" ? body : ""),
        }),
      });
      if (attempts < 3) {
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 10000, message: "Authentication error" }],
          }),
          { status: 403 },
        );
      }
      return Response.json({
        success: true,
        result: [{ results: [{ "1": 1 }] }],
      });
    };

    await Effect.runPromise(
      waitForD1Access({
        accountId: VALID_ACCOUNT_ID,
        apiToken: "fresh-oidc-token",
        databaseId: VALID_D1_ID,
        timeoutMs: 10_000,
        intervalMs: 2_000,
        fetchFn: mockFetch,
        sleep: async (ms) => {
          sleeps.push(ms);
          currentTime += ms;
        },
        now: () => currentTime,
      }),
    );

    expect(attempts).toBe(3);
    expect(sleeps).toEqual([2_000, 2_000]);
    expect(Option.fromUndefinedOr(seenRequests[0])).toEqual(
      Option.some({
        url: `https://api.cloudflare.com/client/v4/accounts/${VALID_ACCOUNT_ID}/d1/database/${VALID_D1_ID}/query`,
        method: "POST",
        body: JSON.stringify({ sql: "SELECT 1" }),
      }),
    );
  });

  test("fails with a descriptive timeout error when Cloudflare keeps returning HTTP 403", async () => {
    let currentTime = 0;
    const sleeps: Array<number> = [];

    const mockFetch: HttpFetch = async () => new Response("Authentication error 10000", { status: 403 });

    const err = await Effect.runPromise(
      Effect.flip(
        waitForD1Access({
          accountId: VALID_ACCOUNT_ID,
          apiToken: "fresh-oidc-token",
          databaseId: VALID_D1_ID,
          timeoutMs: 6_000,
          intervalMs: 2_000,
          fetchFn: mockFetch,
          sleep: async (ms) => {
            sleeps.push(ms);
            currentTime += ms;
          },
          now: () => currentTime,
        }),
      ),
    );

    expect(err).toContain(VALID_D1_ID);
    expect(err).toContain("6s");
    expect(err).toContain("HTTP 403");
    expect(sleeps).toEqual([2_000, 2_000, 2_000]);
  });

  test("parseD1ReadinessDatabaseIdsEnv parses comma/whitespace-separated IDs and rejects invalid ones", async () => {
    const empty = await Effect.runPromise(parseD1ReadinessDatabaseIdsEnv({}));
    expect(empty).toEqual([]);

    const parsed = await Effect.runPromise(
      parseD1ReadinessDatabaseIdsEnv({
        [JIVE_CLOUDFLARE_D1_READINESS_IDS_ENV]: ` ${VALID_D1_ID}, db-secondary  ${VALID_D1_ID} `,
      }),
    );
    expect(parsed).toEqual([VALID_D1_ID, "db-secondary"]);

    const invalidErr = await Effect.runPromise(
      Effect.flip(
        parseD1ReadinessDatabaseIdsEnv({
          [JIVE_CLOUDFLARE_D1_READINESS_IDS_ENV]: "../etc/passwd",
        }),
      ),
    );
    expect(invalidErr).toContain("Invalid D1 database ID");
  });
});
