import { describe, expect, test } from "bun:test";
import { Effect, Option, Predicate, Record, Schema } from "effect";
import {
  ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV,
  ACTIONS_ID_TOKEN_REQUEST_URL_ENV,
  ALCHEMY_STAGE_ENV,
  CI_ENV,
  CLOUDFLARE_ACCOUNT_ID_ENV,
  CLOUDFLARE_API_TOKEN_ENV,
  DiscoveredCatalogSchema,
  GITHUB_ACTIONS_ENV,
  GITHUB_REPOSITORY_ID_ENV,
  JIVE_CLOUDFLARE_CONNECTION_ENV,
  JIVE_CLOUDFLARE_D1_READINESS_IDS_ENV,
  JIVE_ORGANIZATION_HTTP_URL_ENV,
  buildAlchemyDeployEnv,
  hasEnvironmentCloudflareCredentials,
  isCiEnvironment,
  parseD1ReadinessDatabaseIdsEnv,
  resolveCloudflareCredentials,
  resolveDeploymentConnectionId,
  waitForD1Access,
  type DiscoveredCatalog,
  type HttpFetch,
} from "./credentials";

const VALID_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const VALID_D1_ID = "12345678-1234-1234-1234-123456789abc";
const VALID_CI_SESSION_TOKEN = "jive_org_ci.eyJ2IjoxLCJvcmciOiJqaXZlLXNoIn0.hmacsig123";
const BOUND_CONNECTION_ID = "cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft";
const SECOND_CONNECTION_ID = "cloudflare:other9876543210";
const CONVEX_CONNECTION_ID = "backendHostConvex:convex001";

const unusedFetch: HttpFetch = async () => {
  throw new Error("live fetch must never run in unit tests");
};

function makeDiscoveredCatalogJson(overrides: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> {
  return {
    status: "discovered",
    organization: "jive-sh",
    canManage: false,
    connectors: [
      {
        connector: "convex",
        mount: "backendHostConvex",
        name: "Convex",
        providers: [{ provider: "backend-host", resourceTypes: [{ name: "server" }] }],
        connections: [
          {
            ref: "convex.default",
            connector: "convex",
            id: "default",
            mount: "backendHostConvex",
            connectionId: CONVEX_CONNECTION_ID,
            enabled: [{ provider: "backend-host", resourceType: "server" }],
          },
        ],
      },
      {
        connector: "cloudflare",
        mount: "cloudflare",
        name: "Cloudflare",
        providers: [
          { provider: "backend-host", resourceTypes: [{ name: "deployment" }] },
          { provider: "domain-host", resourceTypes: [{ name: "zone" }] },
        ],
        connections: [
          {
            ref: "cloudflare.default",
            connector: "cloudflare",
            id: "default",
            mount: "cloudflare",
            connectionId: BOUND_CONNECTION_ID,
            enabled: [
              { provider: "backend-host", resourceType: "deployment" },
              { provider: "domain-host", resourceType: "zone" },
            ],
          },
        ],
      },
    ],
    defaults: {
      "backend-host": {
        provider: "backend-host",
        ref: "convex.default",
        connector: "convex",
        id: "default",
        mount: "backendHostConvex",
        connectionId: CONVEX_CONNECTION_ID,
        source: "first-connected",
      },
    },
    bindings: [
      {
        scopeKind: "repository",
        scopeId: "421",
        provider: "backend-host",
        resource: "deployment",
        ref: "cloudflare.default",
        connectionId: BOUND_CONNECTION_ID,
      },
    ],
    ...overrides,
  };
}

function decodeCatalog(raw: Readonly<Record<string, unknown>>): DiscoveredCatalog {
  return Schema.decodeUnknownSync(DiscoveredCatalogSchema)(raw);
}

function extractHeader(init: RequestInit, name: string): Option.Option<string> {
  const maybeHeaders = Option.fromUndefinedOr(init.headers);
  if (Option.isNone(maybeHeaders)) return Option.none();
  return Option.fromNullOr(new Headers(maybeHeaders.value).get(name));
}

function extractJsonBody(init: RequestInit): Option.Option<unknown> {
  const maybeBody = Option.fromNullishOr(init.body);
  if (Option.isNone(maybeBody) || typeof maybeBody.value !== "string") return Option.none();
  return Option.some(JSON.parse(maybeBody.value));
}

describe("Cloudflare credential resolution via organization CI sessions", () => {
  test("uses local CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID outside CI and rejects partial env", async () => {
    const localEnv = {
      [CLOUDFLARE_API_TOKEN_ENV]: "cf-token-123",
      [CLOUDFLARE_ACCOUNT_ID_ENV]: VALID_ACCOUNT_ID,
    };
    expect(hasEnvironmentCloudflareCredentials(localEnv)).toBe(true);
    expect(isCiEnvironment(localEnv)).toBe(false);

    const creds = await Effect.runPromise(
      resolveCloudflareCredentials({
        organization: "jive-sh",
        stackName: "edge-api",
        maybeDeploymentName: Option.none(),
        environment: localEnv,
        fetchFn: unusedFetch,
        now: () => 1_000,
      }),
    );
    expect(creds).toEqual({
      accountId: VALID_ACCOUNT_ID,
      apiToken: "cf-token-123",
      source: "environment",
      maybeExpiresAt: Option.none(),
      maybeConnectionId: Option.none(),
    });

    const err1 = await Effect.runPromise(
      Effect.flip(
        resolveCloudflareCredentials({
          organization: "jive-sh",
          stackName: "edge-api",
          maybeDeploymentName: Option.none(),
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
          environment: { [CLOUDFLARE_ACCOUNT_ID_ENV]: VALID_ACCOUNT_ID },
          fetchFn: unusedFetch,
          now: () => 1_000,
        }),
      ),
    );
    expect(err2).toContain(CLOUDFLARE_API_TOKEN_ENV);
  });

  test("refuses static CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID fallback in CI", async () => {
    for (const ciEnv of [
      { [GITHUB_ACTIONS_ENV]: "true", [CLOUDFLARE_API_TOKEN_ENV]: "static-token", [CLOUDFLARE_ACCOUNT_ID_ENV]: VALID_ACCOUNT_ID },
      { [CI_ENV]: "true", [CLOUDFLARE_API_TOKEN_ENV]: "static-token", [CLOUDFLARE_ACCOUNT_ID_ENV]: VALID_ACCOUNT_ID },
      {
        [ACTIONS_ID_TOKEN_REQUEST_URL_ENV]: "https://oidc.invalid/token",
        [ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV]: "actions-secret",
        [CLOUDFLARE_API_TOKEN_ENV]: "static-token",
        [CLOUDFLARE_ACCOUNT_ID_ENV]: VALID_ACCOUNT_ID,
      },
    ]) {
      expect(isCiEnvironment(ciEnv)).toBe(true);
      const err = await Effect.runPromise(
        Effect.flip(
          resolveCloudflareCredentials({
            organization: "jive-sh",
            stackName: "edge-api",
            maybeDeploymentName: Option.none(),
            environment: ciEnv,
            fetchFn: unusedFetch,
            now: () => 10_000,
          }),
        ),
      );
      expect(err).toContain("retired and not permitted in CI");
    }
  });

  test("exchanges OIDC at pinned JIVE_ORGANIZATION_HTTP_URL without directory call, discovers bound connection, and calls connectors:issue", async () => {
    const requests: Array<{
      readonly url: string;
      readonly method: string;
      readonly maybeAuthorization: Option.Option<string>;
      readonly maybeBody: Option.Option<unknown>;
    }> = [];

    const mockFetch: HttpFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push({
        url,
        method: Option.getOrElse(Option.fromUndefinedOr(init.method), () => "GET"),
        maybeAuthorization: extractHeader(init, "authorization"),
        maybeBody: extractJsonBody(init),
      });

      if (url === "https://oidc.invalid/token?audience=jive-organization%3Ajive-sh") {
        return Response.json({ value: "gh-org-oidc-jwt" });
      }
      if (url === "https://jive-sh.convex.site/ci/session") {
        return Response.json({
          status: "authenticated",
          sessionToken: VALID_CI_SESSION_TOKEN,
          expiresAt: 120_000,
          kind: "job",
          holder: "repository:421",
        });
      }
      if (url === "https://jive-sh.convex.cloud/api/query") {
        return Response.json({
          status: "success",
          value: makeDiscoveredCatalogJson(),
        });
      }
      if (url === "https://jive-sh.convex.cloud/api/action") {
        return Response.json({
          status: "success",
          value: {
            status: "issued",
            expiresAt: 180_000,
            variables: {
              CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
              CLOUDFLARE_API_TOKEN: "session-issued-cf-token",
            },
          },
        });
      }
      return new Response(`unexpected ${url}`, { status: 500 });
    };

    const creds = await Effect.runPromise(
      resolveCloudflareCredentials({
        organization: "jive-sh",
        stackName: "@jive-sh/edge",
        maybeDeploymentName: Option.some("jive-edge"),
        environment: {
          [GITHUB_ACTIONS_ENV]: "true",
          [GITHUB_REPOSITORY_ID_ENV]: "421",
          [JIVE_ORGANIZATION_HTTP_URL_ENV]: "https://jive-sh.convex.site",
          [JIVE_CLOUDFLARE_CONNECTION_ENV]: "cloudflare:ignoredlegacy123",
          [ACTIONS_ID_TOKEN_REQUEST_URL_ENV]: "https://oidc.invalid/token",
          [ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV]: "actions-secret",
        },
        fetchFn: mockFetch,
        now: () => 10_000,
      }),
    );

    expect(creds).toEqual({
      accountId: VALID_ACCOUNT_ID,
      apiToken: "session-issued-cf-token",
      source: "jive-ci-session",
      maybeExpiresAt: Option.some(180_000),
      maybeConnectionId: Option.some(BOUND_CONNECTION_ID),
    });

    expect(requests).toEqual([
      {
        url: "https://oidc.invalid/token?audience=jive-organization%3Ajive-sh",
        method: "GET",
        maybeAuthorization: Option.some("Bearer actions-secret"),
        maybeBody: Option.none(),
      },
      {
        url: "https://jive-sh.convex.site/ci/session",
        method: "POST",
        maybeAuthorization: Option.some("Bearer gh-org-oidc-jwt"),
        maybeBody: Option.some({}),
      },
      {
        url: "https://jive-sh.convex.cloud/api/query",
        method: "POST",
        maybeAuthorization: Option.none(),
        maybeBody: Option.some({
          path: "connectors:discover",
          args: { sessionToken: VALID_CI_SESSION_TOKEN },
          format: "convex_encoded_json",
        }),
      },
      {
        url: "https://jive-sh.convex.cloud/api/action",
        method: "POST",
        maybeAuthorization: Option.none(),
        maybeBody: Option.some({
          path: "connectors:issue",
          args: {
            connection: BOUND_CONNECTION_ID,
            grant: {
              resourceType: "deployment",
              instance: "jive-edge",
              permission: "deploy",
            },
            sessionToken: VALID_CI_SESSION_TOKEN,
          },
          format: "convex_encoded_json",
        }),
      },
    ]);
  });

  test("resolves organization server from Jive directory when JIVE_ORGANIZATION_HTTP_URL is unset and defaults instance to stackName", async () => {
    const seenUrls: Array<string> = [];
    const issuePayloads: Array<unknown> = [];

    const mockFetch: HttpFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      seenUrls.push(url);
      if (url === "https://oidc.invalid/token?audience=https%3A%2F%2Fapi.jive.sh") {
        return Response.json({ value: "gh-dir-jwt" });
      }
      if (url === "https://api.jive.sh/api/query") {
        return Response.json({
          status: "success",
          value: "https://jive-sh.convex.cloud",
        });
      }
      if (url === "https://oidc.invalid/token?audience=jive-organization%3Ajive-sh") {
        return Response.json({ value: "gh-org-jwt" });
      }
      if (url === "https://jive-sh.convex.site/ci/session") {
        return Response.json({
          status: "authenticated",
          sessionToken: VALID_CI_SESSION_TOKEN,
          expiresAt: 120_000,
          kind: "job",
          holder: "repository:421",
        });
      }
      if (url === "https://jive-sh.convex.cloud/api/query") {
        return Response.json({
          status: "success",
          value: makeDiscoveredCatalogJson(),
        });
      }
      if (url === "https://jive-sh.convex.cloud/api/action") {
        const maybeBody = extractJsonBody(init);
        if (Option.isSome(maybeBody)) issuePayloads.push(maybeBody.value);
        return Response.json({
          status: "success",
          value: {
            status: "issued",
            expiresAt: 180_000,
            variables: {
              CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
              CLOUDFLARE_API_TOKEN: "dir-issued-token",
            },
          },
        });
      }
      return new Response(`unexpected ${url}`, { status: 500 });
    };

    const creds = await Effect.runPromise(
      resolveCloudflareCredentials({
        organization: "jive-sh",
        stackName: "edge-api",
        maybeDeploymentName: Option.none(),
        environment: {
          [ACTIONS_ID_TOKEN_REQUEST_URL_ENV]: "https://oidc.invalid/token",
          [ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV]: "actions-secret",
        },
        fetchFn: mockFetch,
        now: () => 10_000,
      }),
    );

    expect(creds.source).toBe("jive-ci-session");
    expect(creds.apiToken).toBe("dir-issued-token");
    expect(creds.maybeConnectionId).toEqual(Option.some(BOUND_CONNECTION_ID));
    expect(seenUrls).toEqual([
      "https://oidc.invalid/token?audience=https%3A%2F%2Fapi.jive.sh",
      "https://api.jive.sh/api/query",
      "https://oidc.invalid/token?audience=jive-organization%3Ajive-sh",
      "https://jive-sh.convex.site/ci/session",
      "https://jive-sh.convex.cloud/api/query",
      "https://jive-sh.convex.cloud/api/action",
    ]);
    expect(issuePayloads).toEqual([
      {
        path: "connectors:issue",
        args: {
          connection: BOUND_CONNECTION_ID,
          grant: {
            resourceType: "deployment",
            instance: "edge-api",
            permission: "deploy",
          },
          sessionToken: VALID_CI_SESSION_TOKEN,
        },
        format: "convex_encoded_json",
      },
    ]);
  });

  test("fails closed before requesting OIDC on invalid JIVE_ORGANIZATION_HTTP_URL or invalid GITHUB_REPOSITORY_ID", async () => {
    for (const badOrigin of [
      "http://jive-sh.convex.site",
      "https://jive-sh.convex.site/path",
      "https://jive-sh.convex.site?q=1",
      "https://jive-sh.convex.cloud",
      "https://user@jive-sh.convex.site",
    ]) {
      const err = await Effect.runPromise(
        Effect.flip(
          resolveCloudflareCredentials({
            organization: "jive-sh",
            stackName: "edge-api",
            maybeDeploymentName: Option.none(),
            environment: {
              [JIVE_ORGANIZATION_HTTP_URL_ENV]: badOrigin,
              [ACTIONS_ID_TOKEN_REQUEST_URL_ENV]: "https://oidc.invalid/token",
              [ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV]: "actions-secret",
            },
            fetchFn: unusedFetch,
            now: () => 10_000,
          }),
        ),
      );
      expect(err).toContain(JIVE_ORGANIZATION_HTTP_URL_ENV);
    }

    const badRepoErr = await Effect.runPromise(
      Effect.flip(
        resolveCloudflareCredentials({
          organization: "jive-sh",
          stackName: "edge-api",
          maybeDeploymentName: Option.none(),
          environment: {
            [JIVE_ORGANIZATION_HTTP_URL_ENV]: "https://jive-sh.convex.site",
            [GITHUB_REPOSITORY_ID_ENV]: "not-a-number",
            [ACTIONS_ID_TOKEN_REQUEST_URL_ENV]: "https://oidc.invalid/token",
            [ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV]: "actions-secret",
          },
          fetchFn: unusedFetch,
          now: () => 10_000,
        }),
      ),
    );
    expect(badRepoErr).toContain(GITHUB_REPOSITORY_ID_ENV);
  });

  test("fails closed on /ci/session refusal, non-deploy ci-job kind, holder mismatch, expired/oversized lifetime, or credential echo", async () => {
    const runSessionCase = async (sessionResponse: Response) => {
      const seenUrls: Array<string> = [];
      const mockFetch: HttpFetch = async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        seenUrls.push(url);
        if (url.startsWith("https://oidc.invalid/token")) return Response.json({ value: "gh-org-jwt" });
        if (url === "https://jive-sh.convex.site/ci/session") return sessionResponse;
        return new Response("must not proceed past /ci/session", { status: 500 });
      };

      const err = await Effect.runPromise(
        Effect.flip(
          resolveCloudflareCredentials({
            organization: "jive-sh",
            stackName: "edge-api",
            maybeDeploymentName: Option.none(),
            environment: {
              [JIVE_ORGANIZATION_HTTP_URL_ENV]: "https://jive-sh.convex.site",
              [GITHUB_REPOSITORY_ID_ENV]: "421",
              [ACTIONS_ID_TOKEN_REQUEST_URL_ENV]: "https://oidc.invalid/token",
              [ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV]: "actions-secret",
            },
            fetchFn: mockFetch,
            now: () => 10_000,
          }),
        ),
      );
      expect(seenUrls).toEqual(["https://oidc.invalid/token?audience=jive-organization%3Ajive-sh", "https://jive-sh.convex.site/ci/session"]);
      return err;
    };

    const refusedErr = await runSessionCase(Response.json({ status: "refused", reason: "branch not allowed\ninjected" }, { status: 403 }));
    expect(refusedErr).toContain("refused");
    expect(refusedErr).toContain("branch not allowed injected");
    expect(refusedErr).not.toContain("\n");

    const narrowKindErr = await runSessionCase(
      Response.json({
        status: "authenticated",
        sessionToken: VALID_CI_SESSION_TOKEN,
        expiresAt: 120_000,
        kind: "ci-job",
        holder: "ci-job:421",
      }),
    );
    expect(narrowKindErr).toContain("ci-job");

    const holderMismatchErr = await runSessionCase(
      Response.json({
        status: "authenticated",
        sessionToken: VALID_CI_SESSION_TOKEN,
        expiresAt: 120_000,
        kind: "job",
        holder: "repository:999",
      }),
    );
    expect(holderMismatchErr).toContain("repository:421");

    const expiredErr = await runSessionCase(
      Response.json({
        status: "authenticated",
        sessionToken: VALID_CI_SESSION_TOKEN,
        expiresAt: 10_000,
        kind: "job",
        holder: "repository:421",
      }),
    );
    expect(expiredErr).toContain("already-expired");

    const tooLongErr = await runSessionCase(
      Response.json({
        status: "authenticated",
        sessionToken: VALID_CI_SESSION_TOKEN,
        expiresAt: 10_000 + 3_600_001,
        kind: "job",
        holder: "repository:421",
      }),
    );
    expect(tooLongErr).toContain("1-hour lifetime");

    const echoedErr = await runSessionCase(
      Response.json({
        status: "refused",
        reason: "invalid bearer gh-org-jwt",
      }),
    );
    expect(echoedErr).toContain("returned a credential");
  });

  test("fails closed on mismatched discovery organization, unavailable repository binding, or connectors:issue refusal/expiry", async () => {
    const runAfterSession = async (discoverBody: unknown, issueBody: unknown) => {
      const seenPaths: Array<string> = [];
      const mockFetch: HttpFetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("https://oidc.invalid/token")) return Response.json({ value: "gh-org-jwt" });
        if (url === "https://jive-sh.convex.site/ci/session") {
          return Response.json({
            status: "authenticated",
            sessionToken: VALID_CI_SESSION_TOKEN,
            expiresAt: 120_000,
            kind: "job",
            holder: "repository:421",
          });
        }
        const maybeBody = extractJsonBody(init);
        if (Option.isSome(maybeBody) && Predicate.isObject(maybeBody.value) && Predicate.hasProperty(maybeBody.value, "path")) {
          seenPaths.push(String(maybeBody.value.path));
        }
        if (url === "https://jive-sh.convex.cloud/api/query") return Response.json(discoverBody);
        if (url === "https://jive-sh.convex.cloud/api/action") return Response.json(issueBody);
        return new Response("unexpected", { status: 500 });
      };

      const err = await Effect.runPromise(
        Effect.flip(
          resolveCloudflareCredentials({
            organization: "jive-sh",
            stackName: "@jive-sh/skill-sync-service",
            maybeDeploymentName: Option.some("jive-skill-sync"),
            environment: {
              [JIVE_ORGANIZATION_HTTP_URL_ENV]: "https://jive-sh.convex.site",
              [GITHUB_REPOSITORY_ID_ENV]: "421",
              [ACTIONS_ID_TOKEN_REQUEST_URL_ENV]: "https://oidc.invalid/token",
              [ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV]: "actions-secret",
            },
            fetchFn: mockFetch,
            now: () => 10_000,
          }),
        ),
      );
      return { err, seenPaths };
    };

    const wrongOrg = await runAfterSession(
      { status: "success", value: makeDiscoveredCatalogJson({ organization: "other-org" }) },
      { status: "success", value: {} },
    );
    expect(wrongOrg.err).toContain("other-org");
    expect(wrongOrg.seenPaths).toEqual(["connectors:discover"]);

    // Disconnected binding with same nickname (`cloudflare.default`) must fail closed and NEVER call connectors:issue.
    const unavailableBinding = await runAfterSession(
      {
        status: "success",
        value: makeDiscoveredCatalogJson({
          bindings: [
            {
              scopeKind: "repository",
              scopeId: "421",
              provider: "backend-host",
              resource: "deployment",
              ref: "cloudflare.default",
              connectionId: "cloudflare:disconnected001",
              unavailable: true,
            },
          ],
        }),
      },
      { status: "success", value: {} },
    );
    expect(unavailableBinding.err).toContain("not active");
    expect(unavailableBinding.seenPaths).toEqual(["connectors:discover"]);

    const refusedIssue = await runAfterSession(
      { status: "success", value: makeDiscoveredCatalogJson() },
      { status: "success", value: { status: "refused", reason: "branch not permitted" } },
    );
    expect(refusedIssue.err).toContain("refused");
    expect(refusedIssue.err).toContain("jive-skill-sync");
    expect(refusedIssue.err).toContain("branch not permitted");
    expect(refusedIssue.seenPaths).toEqual(["connectors:discover", "connectors:issue"]);

    const expiredIssue = await runAfterSession(
      { status: "success", value: makeDiscoveredCatalogJson() },
      {
        status: "success",
        value: {
          status: "issued",
          expiresAt: 10_000,
          variables: {
            CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
            CLOUDFLARE_API_TOKEN: "expired-token",
          },
        },
      },
    );
    expect(expiredIssue.err).toContain("already-expired");
  });
});

describe("resolveDeploymentConnectionId binding precedence & fail-closed rules", () => {
  test("ranks immutable repo ID + exact resource ahead of provider-wide and owner/name bindings", async () => {
    const catalog = decodeCatalog(
      makeDiscoveredCatalogJson({
        connectors: [
          {
            connector: "cloudflare",
            mount: "cloudflare",
            name: "Cloudflare",
            providers: [{ provider: "backend-host", resourceTypes: [{ name: "deployment" }] }],
            connections: [
              {
                ref: "cloudflare.primary",
                connector: "cloudflare",
                id: "primary",
                mount: "cloudflare",
                connectionId: BOUND_CONNECTION_ID,
                enabled: [{ provider: "backend-host", resourceType: "deployment" }],
              },
              {
                ref: "cloudflare.secondary",
                connector: "cloudflare",
                id: "secondary",
                mount: "cloudflare",
                connectionId: SECOND_CONNECTION_ID,
                enabled: [{ provider: "backend-host", resourceType: "deployment" }],
              },
            ],
          },
        ],
        bindings: [
          {
            scopeKind: "repository",
            scopeId: "jive-sh/edge",
            provider: "backend-host",
            resource: "deployment",
            ref: "cloudflare.secondary",
            connectionId: SECOND_CONNECTION_ID,
          },
          {
            scopeKind: "repository",
            scopeId: "421",
            provider: "backend-host",
            ref: "cloudflare.secondary",
            connectionId: SECOND_CONNECTION_ID,
          },
          {
            scopeKind: "repository",
            scopeId: "421",
            provider: "backend-host",
            resource: "deployment",
            ref: "cloudflare.primary",
            connectionId: BOUND_CONNECTION_ID,
          },
        ],
      }),
    );

    const resolved = await Effect.runPromise(resolveDeploymentConnectionId(catalog));
    expect(resolved).toBe(BOUND_CONNECTION_ID);
  });

  test("falls back to sole active backend-host.deployment connection when default points to Convex (backend-host.server)", async () => {
    const catalog = decodeCatalog(makeDiscoveredCatalogJson({ bindings: [] }));
    const resolved = await Effect.runPromise(resolveDeploymentConnectionId(catalog));
    expect(resolved).toBe(BOUND_CONNECTION_ID);
  });

  test("uses matching provider default when multiple Cloudflare connections exist and no repo binding is present", async () => {
    const catalog = decodeCatalog(
      makeDiscoveredCatalogJson({
        connectors: [
          {
            connector: "cloudflare",
            mount: "cloudflare",
            name: "Cloudflare",
            providers: [{ provider: "backend-host", resourceTypes: [{ name: "deployment" }] }],
            connections: [
              {
                ref: "cloudflare.one",
                connector: "cloudflare",
                id: "one",
                mount: "cloudflare",
                connectionId: BOUND_CONNECTION_ID,
                enabled: [{ provider: "backend-host", resourceType: "deployment" }],
              },
              {
                ref: "cloudflare.two",
                connector: "cloudflare",
                id: "two",
                mount: "cloudflare",
                connectionId: SECOND_CONNECTION_ID,
                enabled: [{ provider: "backend-host", resourceType: "deployment" }],
              },
            ],
          },
        ],
        defaults: {
          "backend-host": {
            provider: "backend-host",
            ref: "cloudflare.two",
            connector: "cloudflare",
            id: "two",
            mount: "cloudflare",
            connectionId: SECOND_CONNECTION_ID,
            source: "configured",
          },
        },
        bindings: [],
      }),
    );
    const resolved = await Effect.runPromise(resolveDeploymentConnectionId(catalog));
    expect(resolved).toBe(SECOND_CONNECTION_ID);
  });

  test("fails closed on disconnected binding without unavailable flag, disabled resource, or multiple ambiguous connections", async () => {
    // Reused ref ("cloudflare.default") with stale connectionId must fail closed.
    const staleIdCatalog = decodeCatalog(
      makeDiscoveredCatalogJson({
        bindings: [
          {
            scopeKind: "repository",
            scopeId: "421",
            provider: "backend-host",
            resource: "deployment",
            ref: "cloudflare.default",
            connectionId: "cloudflare:gone",
          },
        ],
      }),
    );
    const staleErr = await Effect.runPromise(Effect.flip(resolveDeploymentConnectionId(staleIdCatalog)));
    expect(staleErr).toContain("not active");

    // Bound connection has backend-host.deployment disabled.
    const disabledCatalog = decodeCatalog(
      makeDiscoveredCatalogJson({
        connectors: [
          {
            connector: "cloudflare",
            mount: "cloudflare",
            name: "Cloudflare",
            providers: [{ provider: "backend-host", resourceTypes: [{ name: "deployment" }] }],
            connections: [
              {
                ref: "cloudflare.default",
                connector: "cloudflare",
                id: "default",
                mount: "cloudflare",
                connectionId: BOUND_CONNECTION_ID,
                enabled: [{ provider: "domain-host", resourceType: "zone" }],
              },
            ],
          },
        ],
      }),
    );
    const disabledErr = await Effect.runPromise(Effect.flip(resolveDeploymentConnectionId(disabledCatalog)));
    expect(disabledErr).toContain("enabled");

    // Multiple active Cloudflare connections with no binding and Convex as default must fail closed.
    const ambiguousCatalog = decodeCatalog(
      makeDiscoveredCatalogJson({
        connectors: [
          {
            connector: "cloudflare",
            mount: "cloudflare",
            name: "Cloudflare",
            providers: [{ provider: "backend-host", resourceTypes: [{ name: "deployment" }] }],
            connections: [
              {
                ref: "cloudflare.one",
                connector: "cloudflare",
                id: "one",
                mount: "cloudflare",
                connectionId: BOUND_CONNECTION_ID,
                enabled: [{ provider: "backend-host", resourceType: "deployment" }],
              },
              {
                ref: "cloudflare.two",
                connector: "cloudflare",
                id: "two",
                mount: "cloudflare",
                connectionId: SECOND_CONNECTION_ID,
                enabled: [{ provider: "backend-host", resourceType: "deployment" }],
              },
            ],
          },
        ],
        bindings: [],
      }),
    );
    const ambiguousErr = await Effect.runPromise(Effect.flip(resolveDeploymentConnectionId(ambiguousCatalog)));
    expect(ambiguousErr).toContain("Multiple active connections");
  });
});

describe("buildAlchemyDeployEnv, waitForD1Access & parseD1ReadinessDatabaseIdsEnv", () => {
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
        source: "jive-ci-session",
        maybeExpiresAt: Option.some(99_999),
        maybeConnectionId: Option.some(BOUND_CONNECTION_ID),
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

  test("polls D1 SELECT 1 with Bearer token and succeeds after transient HTTP 401 and HTTP 403 responses", async () => {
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
      if (attempts === 1) {
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 10000, message: "Authentication error" }],
          }),
          { status: 401 },
        );
      }
      if (attempts === 2) {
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
        apiToken: "fresh-session-token",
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
          apiToken: "fresh-session-token",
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
