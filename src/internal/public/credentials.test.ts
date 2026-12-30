import { describe, expect, test } from "bun:test";
import { Array as Arr, Effect, Option, Record } from "effect";
import { buildWranglerDeployEnv, issueJiveCloudflareCredentials, resolveCloudflareCredentials, waitForD1Access, type HttpFetch } from "./credentials";

const VALID_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const VALID_CONNECTION = "cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft";

const unusedFetch: HttpFetch = async () => {
  throw new Error("fetch should not be called");
};

describe("resolveCloudflareCredentials", () => {
  test("uses CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID directly when both are present", async () => {
    const creds = await Effect.runPromise(
      resolveCloudflareCredentials({
        organization: "jive-sh",
        workerName: "jive-edge",
        maybeConnection: Option.none(),
        environment: {
          CLOUDFLARE_API_TOKEN: "cf_token_abc",
          CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
        },
        fetchFn: unusedFetch,
        now: () => 1_000,
      }),
    );

    expect(creds).toEqual({
      accountId: VALID_ACCOUNT_ID,
      apiToken: "cf_token_abc",
      source: "environment",
      maybeExpiresAt: Option.none(),
    });
  });

  test("fails when only one of CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID is set", async () => {
    const missingAccount = await Effect.runPromise(
      Effect.flip(
        resolveCloudflareCredentials({
          organization: "jive-sh",
          workerName: "jive-edge",
          maybeConnection: Option.none(),
          environment: { CLOUDFLARE_API_TOKEN: "cf_token_abc" },
          fetchFn: unusedFetch,
          now: () => 1_000,
        }),
      ),
    );
    expect(missingAccount).toContain("CLOUDFLARE_ACCOUNT_ID is missing");

    const missingToken = await Effect.runPromise(
      Effect.flip(
        resolveCloudflareCredentials({
          organization: "jive-sh",
          workerName: "jive-edge",
          maybeConnection: Option.none(),
          environment: { CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID },
          fetchFn: unusedFetch,
          now: () => 1_000,
        }),
      ),
    );
    expect(missingToken).toContain("CLOUDFLARE_API_TOKEN is missing");
  });

  test("issues short-lived credentials through Jive OIDC directory + org server", async () => {
    const calls: Array<{ readonly url: string; readonly method: string }> = [];
    const mockFetch: HttpFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = Option.getOrElse(Option.fromUndefinedOr(init.method), () => "GET");
      calls.push({ url, method });

      if (url.startsWith("https://oidc.github.invalid/token")) {
        return Response.json({ value: "oidc-jwt-token" });
      }
      if (url === "https://api.jive.sh/api/query") {
        return Response.json({ status: "success", value: "https://jive-sh-org.convex.cloud" });
      }
      if (url === "https://jive-sh-org.convex.site/ci/connectors/issue") {
        return Response.json({
          status: "issued",
          expiresAt: 10_000,
          variables: {
            CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
            CLOUDFLARE_API_TOKEN: "issued_cf_token_123",
          },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const creds = await Effect.runPromise(
      resolveCloudflareCredentials({
        organization: "jive-sh",
        workerName: "jive-edge",
        maybeConnection: Option.some(VALID_CONNECTION),
        environment: {
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.invalid/token",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "actions-secret",
        },
        fetchFn: mockFetch,
        now: () => 5_000,
      }),
    );

    expect(creds).toEqual({
      accountId: VALID_ACCOUNT_ID,
      apiToken: "issued_cf_token_123",
      source: "jive-oidc",
      maybeExpiresAt: Option.some(10_000),
    });
    expect(calls).toHaveLength(4);
    expect(Arr.get(calls, 3).pipe(Option.map((c) => c.url))).toEqual(Option.some("https://jive-sh-org.convex.site/ci/connectors/issue"));
  });

  test("rejects refused grants and expired tokens", async () => {
    const refusedFetch: HttpFetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("https://oidc.github.invalid/token")) return Response.json({ value: "oidc-jwt" });
      if (url === "https://api.jive.sh/api/query") return Response.json({ status: "success", value: "https://jive-sh.convex.cloud" });
      return Response.json({ status: "refused", reason: "Repository has no deploy grant\nfor worker" });
    };

    const refusalErr = await Effect.runPromise(
      Effect.flip(
        issueJiveCloudflareCredentials({
          organization: "jive-sh",
          workerName: "jive-edge",
          maybeConnection: Option.some(VALID_CONNECTION),
          environment: {
            ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.invalid/token",
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "actions-secret",
          },
          fetchFn: refusedFetch,
          now: () => 5_000,
        }),
      ),
    );
    expect(refusalErr).toContain("Jive deployment refused for jive-edge");
    expect(refusalErr).not.toContain("\n");

    const expiredFetch: HttpFetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("https://oidc.github.invalid/token")) return Response.json({ value: "oidc-jwt" });
      if (url === "https://api.jive.sh/api/query") return Response.json({ status: "success", value: "https://jive-sh.convex.cloud" });
      return Response.json({
        status: "issued",
        expiresAt: 4_000,
        variables: {
          CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
          CLOUDFLARE_API_TOKEN: "expired_token",
        },
      });
    };

    const expiredErr = await Effect.runPromise(
      Effect.flip(
        issueJiveCloudflareCredentials({
          organization: "jive-sh",
          workerName: "jive-edge",
          maybeConnection: Option.some(VALID_CONNECTION),
          environment: {
            ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.invalid/token",
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "actions-secret",
          },
          fetchFn: expiredFetch,
          now: () => 5_000,
        }),
      ),
    );
    expect(expiredErr).toContain("already-expired");
  });
});

describe("waitForD1Access & buildWranglerDeployEnv", () => {
  test("retries transient HTTP 403 until D1 accepts the token", async () => {
    let attempts = 0;
    let clock = 0;
    const slept: Array<number> = [];

    const mockFetch: HttpFetch = async () => {
      attempts += 1;
      if (attempts < 3) return new Response("forbidden", { status: 403 });
      return Response.json({ success: true });
    };

    await Effect.runPromise(
      waitForD1Access({
        accountId: VALID_ACCOUNT_ID,
        apiToken: "cf-token",
        databaseId: "db-id-1",
        timeoutMs: 10_000,
        intervalMs: 1_000,
        fetchFn: mockFetch,
        sleep: async (ms) => {
          slept.push(ms);
          clock += ms;
        },
        now: () => clock,
      }),
    );

    expect(attempts).toBe(3);
    expect(slept).toEqual([1_000, 1_000]);
  });

  test("fails when D1 continues refusing past timeoutMs", async () => {
    let clock = 0;
    const err = await Effect.runPromise(
      Effect.flip(
        waitForD1Access({
          accountId: VALID_ACCOUNT_ID,
          apiToken: "cf-token",
          databaseId: "db-id-1",
          timeoutMs: 2_000,
          intervalMs: 1_000,
          fetchFn: async () => new Response("forbidden", { status: 403 }),
          sleep: async (ms) => {
            clock += ms;
          },
          now: () => clock,
        }),
      ),
    );

    expect(err).toContain("never became usable for D1");
    expect(err).toContain("HTTP 403");
  });

  test("strips GitHub OIDC variables and injects Cloudflare credentials", () => {
    const childEnv = buildWranglerDeployEnv(
      {
        PATH: "/usr/bin",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "secret-oidc",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.invalid",
      },
      {
        accountId: VALID_ACCOUNT_ID,
        apiToken: "cf-live-token",
        source: "jive-oidc",
        maybeExpiresAt: Option.some(99_999),
      },
    );

    expect(Record.get(childEnv, "PATH")).toEqual(Option.some("/usr/bin"));
    expect(Record.get(childEnv, "CLOUDFLARE_ACCOUNT_ID")).toEqual(Option.some(VALID_ACCOUNT_ID));
    expect(Record.get(childEnv, "CLOUDFLARE_API_TOKEN")).toEqual(Option.some("cf-live-token"));
    expect(Record.get(childEnv, "ACTIONS_ID_TOKEN_REQUEST_TOKEN")).toEqual(Option.none());
    expect(Record.get(childEnv, "ACTIONS_ID_TOKEN_REQUEST_URL")).toEqual(Option.none());
  });
});
