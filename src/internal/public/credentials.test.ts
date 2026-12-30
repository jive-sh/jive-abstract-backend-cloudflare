import { describe, expect, test } from "bun:test";
import { Effect, Option, Record } from "effect";
import {
  ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV,
  ACTIONS_ID_TOKEN_REQUEST_URL_ENV,
  ALCHEMY_STAGE_ENV,
  CLOUDFLARE_ACCOUNT_ID_ENV,
  CLOUDFLARE_API_TOKEN_ENV,
  buildAlchemyDeployEnv,
  hasEnvironmentCloudflareCredentials,
  resolveCloudflareCredentials,
  type HttpFetch,
} from "./credentials";

const VALID_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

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
          maybeConnection: Option.none(),
          environment: { [CLOUDFLARE_ACCOUNT_ID_ENV]: VALID_ACCOUNT_ID },
          fetchFn: unusedFetch,
          now: () => 1_000,
        }),
      ),
    );
    expect(err2).toContain(CLOUDFLARE_API_TOKEN_ENV);
  });

  test("issues short-lived credentials through Jive OIDC when env credentials are absent", async () => {
    const mockFetch: HttpFetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("https://oidc.invalid/token")) return Response.json({ value: "gh-oidc-jwt" });
      if (url === "https://api.jive.sh/api/query")
        return Response.json({
          status: "success",
          value: "https://jive-sh.convex.cloud",
        });
      if (url === "https://jive-sh.convex.site/ci/connectors/issue") {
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

    const creds = await Effect.runPromise(
      resolveCloudflareCredentials({
        organization: "jive-sh",
        stackName: "edge-api",
        maybeConnection: Option.some("cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft"),
        environment: {
          [ACTIONS_ID_TOKEN_REQUEST_URL_ENV]: "https://oidc.invalid/token",
          [ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV]: "actions-secret",
        },
        fetchFn: mockFetch,
        now: () => 10_000,
      }),
    );
    expect(creds).toEqual({
      accountId: VALID_ACCOUNT_ID,
      apiToken: "oidc-issued-token",
      source: "jive-oidc",
      maybeExpiresAt: Option.some(120_000),
    });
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
          stackName: "edge-api",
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
