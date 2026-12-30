import { Array as Arr, Effect, Option, Record, Schema, pipe } from "effect";
import { D1_DATABASE_ID_PATTERN, DEFAULT_D1_READINESS_INTERVAL_MS, DEFAULT_D1_READINESS_TIMEOUT_MS } from "./manifest";

export { DEFAULT_D1_READINESS_INTERVAL_MS, DEFAULT_D1_READINESS_TIMEOUT_MS };

export const DEFAULT_JIVE_DIRECTORY_URL = "https://api.jive.sh";
export const CLOUDFLARE_API_TOKEN_ENV = "CLOUDFLARE_API_TOKEN";
export const CLOUDFLARE_ACCOUNT_ID_ENV = "CLOUDFLARE_ACCOUNT_ID";
export const ALCHEMY_STAGE_ENV = "ALCHEMY_STAGE";
export const JIVE_CLOUDFLARE_CONNECTION_ENV = "JIVE_CLOUDFLARE_CONNECTION";
export const JIVE_CLOUDFLARE_D1_READINESS_IDS_ENV = "JIVE_CLOUDFLARE_D1_READINESS_IDS";
export const JIVE_DIRECTORY_URL_ENV = "JIVE_DIRECTORY_URL";
export const ACTIONS_ID_TOKEN_REQUEST_URL_ENV = "ACTIONS_ID_TOKEN_REQUEST_URL";
export const ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";

const CONNECTION_PATTERN = /^cloudflare:[a-z0-9]+$/;
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/;
const API_TOKEN_PATTERN = /^[\w-]+$/;

/** Credentials required by Alchemy (`@alchemy.run/cloudflare`) to deploy a Cloudflare stack. */
export interface CloudflareCredentials {
  readonly accountId: string;
  readonly apiToken: string;
  readonly source: "environment" | "jive-oidc";
  readonly maybeExpiresAt: Option.Option<number>;
}

/** Injectable HTTP fetch function signature for testability without live network requests. */
export type HttpFetch = (input: string | URL, init: RequestInit) => Promise<Response>;

/** Inputs to `issueJiveCloudflareCredentials` and `resolveCloudflareCredentials`. */
export interface IssueCredentialsInput {
  readonly organization: string;
  readonly stackName: string;
  readonly maybeDeploymentName: Option.Option<string>;
  readonly maybeConnection: Option.Option<string>;
  readonly environment: Readonly<Record<string, string>>;
  readonly fetchFn: HttpFetch;
  readonly now: () => number;
}

/** Inputs to `waitForD1Access`. */
export interface WaitForD1AccessInput {
  readonly accountId: string;
  readonly apiToken: string;
  readonly databaseId: string;
  readonly timeoutMs: number;
  readonly intervalMs: number;
  readonly fetchFn: HttpFetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

const IdentityResponseSchema = Schema.Struct({
  value: Schema.NonEmptyString,
});

const DirectoryResponseSchema = Schema.Struct({
  status: Schema.Literal("success"),
  value: Schema.NonEmptyString.check(Schema.isPattern(/^https:\/\/[a-z0-9-]+\.convex\.cloud$/)),
});

const IssueRefusalSchema = Schema.Struct({
  status: Schema.Literals(["refused", "unavailable"]),
  reason: Schema.String.check(Schema.isMaxLength(512)),
});

const IssuedCredentialsSchema = Schema.Struct({
  status: Schema.Literal("issued"),
  expiresAt: Schema.Finite.check(Schema.isInt()),
  variables: Schema.Struct({
    CLOUDFLARE_ACCOUNT_ID: Schema.NonEmptyString.check(Schema.isPattern(ACCOUNT_ID_PATTERN)),
    CLOUDFLARE_API_TOKEN: Schema.NonEmptyString.check(Schema.isPattern(API_TOKEN_PATTERN)),
  }),
});

function nonEmptyEnv(env: Readonly<Record<string, string>>, key: string): Option.Option<string> {
  return pipe(
    Record.get(env, key),
    Option.map((value) => value.trim()),
    Option.filter((value) => value.length > 0),
  );
}

/** True when both `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set and non-empty. */
export function hasEnvironmentCloudflareCredentials(env: Readonly<Record<string, string>>): boolean {
  return Option.isSome(nonEmptyEnv(env, CLOUDFLARE_API_TOKEN_ENV)) && Option.isSome(nonEmptyEnv(env, CLOUDFLARE_ACCOUNT_ID_ENV));
}

/**
 * Parses `JIVE_CLOUDFLARE_D1_READINESS_IDS` (comma- or whitespace-separated D1 database IDs) from the environment,
 * validating every database ID against `D1_DATABASE_ID_PATTERN` and deduplicating the result.
 */
export function parseD1ReadinessDatabaseIdsEnv(env: Readonly<Record<string, string>>): Effect.Effect<ReadonlyArray<string>, string> {
  const maybeRaw = nonEmptyEnv(env, JIVE_CLOUDFLARE_D1_READINESS_IDS_ENV);
  if (Option.isNone(maybeRaw)) {
    return Effect.succeed([]);
  }
  const tokens = maybeRaw.value
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  for (const token of tokens) {
    if (!D1_DATABASE_ID_PATTERN.test(token)) {
      return Effect.fail(`Invalid D1 database ID "${token}" in ${JIVE_CLOUDFLARE_D1_READINESS_IDS_ENV}: expected alphanumeric characters and hyphens only.`);
    }
  }
  return Effect.succeed(Arr.dedupe(tokens));
}

function requestJson(input: {
  readonly url: URL;
  readonly bearer: string;
  readonly maybeBody: Option.Option<Readonly<Record<string, unknown>>>;
  readonly fetchFn: HttpFetch;
}): Effect.Effect<unknown, string> {
  return Effect.tryPromise({
    try: async () => {
      const init: RequestInit = Option.match(input.maybeBody, {
        onNone: () => ({
          redirect: "error" as const,
          signal: AbortSignal.timeout(30_000),
          headers: {
            Authorization: `Bearer ${input.bearer}`,
            "Content-Type": "application/json",
          },
        }),
        onSome: (body) => ({
          method: "POST",
          redirect: "error" as const,
          signal: AbortSignal.timeout(30_000),
          headers: {
            Authorization: `Bearer ${input.bearer}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      });
      const response = await input.fetchFn(input.url, init);
      if (!response.ok) {
        throw new Error(`Deployment authorization failed at ${input.url.host} (HTTP ${response.status}).`);
      }
      const parsed: unknown = await response.json();
      return parsed;
    },
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
}

/**
 * Issues short-lived Cloudflare deployment credentials (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`)
 * through Jive's OIDC connector flow (`backend-host.deployment` grant with `permission: "deploy"`).
 */
export function issueJiveCloudflareCredentials(input: IssueCredentialsInput): Effect.Effect<CloudflareCredentials, string> {
  return Effect.gen(function* () {
    const grantInstance = Option.getOrElse(input.maybeDeploymentName, () => input.stackName);
    const maybeConnection = Option.orElse(input.maybeConnection, () => nonEmptyEnv(input.environment, JIVE_CLOUDFLARE_CONNECTION_ENV));
    if (Option.isNone(maybeConnection) || !CONNECTION_PATTERN.test(maybeConnection.value)) {
      return yield* Effect.fail(
        `No valid Jive Cloudflare connection configured (expected "cloudflare:<id>" in jive.cloudflare.connection or ${JIVE_CLOUDFLARE_CONNECTION_ENV}).`,
      );
    }

    const maybeTokenUrl = nonEmptyEnv(input.environment, ACTIONS_ID_TOKEN_REQUEST_URL_ENV);
    const maybeTokenSecret = nonEmptyEnv(input.environment, ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV);
    if (Option.isNone(maybeTokenUrl) || Option.isNone(maybeTokenSecret)) {
      return yield* Effect.fail(
        `Missing ${ACTIONS_ID_TOKEN_REQUEST_URL_ENV} / ${ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV}: deploy from a signed GitHub Actions job with id-token: write, or set ${CLOUDFLARE_API_TOKEN_ENV} and ${CLOUDFLARE_ACCOUNT_ID_ENV}.`,
      );
    }

    const directoryUrl = Option.getOrElse(nonEmptyEnv(input.environment, JIVE_DIRECTORY_URL_ENV), () => DEFAULT_JIVE_DIRECTORY_URL);

    const requestIdentity = (audience: string): Effect.Effect<string, string> =>
      Effect.gen(function* () {
        const oidcUrl = new URL(maybeTokenUrl.value);
        oidcUrl.searchParams.set("audience", audience);
        const raw = yield* requestJson({
          url: oidcUrl,
          bearer: maybeTokenSecret.value,
          maybeBody: Option.none(),
          fetchFn: input.fetchFn,
        });
        const decoded = yield* pipe(
          Schema.decodeUnknownEffect(IdentityResponseSchema)(raw),
          Effect.mapError(() => "Missing GitHub Actions identity token in OIDC response."),
        );
        return decoded.value;
      });

    const directoryToken = yield* requestIdentity(directoryUrl);
    const directoryRaw = yield* requestJson({
      url: new URL("/api/query", directoryUrl),
      bearer: directoryToken,
      maybeBody: Option.some({
        path: "organizationBuildPlan:authenticatedUrl",
        args: { name: input.organization },
        format: "convex_encoded_json",
      }),
      fetchFn: input.fetchFn,
    });

    const directoryRecord = yield* pipe(
      Schema.decodeUnknownEffect(DirectoryResponseSchema)(directoryRaw),
      Effect.mapError(() => `Jive directory could not resolve the organization server for "${input.organization}".`),
    );

    const orgToken = yield* requestIdentity(`jive-organization:${input.organization}`);
    const issueUrl = new URL("/ci/connectors/issue", directoryRecord.value.replace(/\.cloud$/, ".site"));
    const issueRaw = yield* requestJson({
      url: issueUrl,
      bearer: orgToken,
      maybeBody: Option.some({
        connection: maybeConnection.value,
        grant: {
          resourceType: "deployment",
          instance: grantInstance,
          permission: "deploy",
        },
      }),
      fetchFn: input.fetchFn,
    });

    const maybeRefusal = Schema.decodeUnknownOption(IssueRefusalSchema)(issueRaw);
    if (Option.isSome(maybeRefusal)) {
      const sanitizedReason = maybeRefusal.value.reason.replace(/[\r\n]/g, " ");
      return yield* Effect.fail(`Jive deployment ${maybeRefusal.value.status} for ${grantInstance}. ${sanitizedReason}`);
    }

    const issued = yield* pipe(
      Schema.decodeUnknownEffect(IssuedCredentialsSchema)(issueRaw),
      Effect.mapError(() => `Jive did not issue a valid deployment credential for ${grantInstance}.`),
    );

    if (issued.expiresAt <= input.now()) {
      return yield* Effect.fail(`Jive issued an already-expired deployment credential for ${grantInstance}.`);
    }

    return {
      accountId: issued.variables.CLOUDFLARE_ACCOUNT_ID,
      apiToken: issued.variables.CLOUDFLARE_API_TOKEN,
      source: "jive-oidc" as const,
      maybeExpiresAt: Option.some(issued.expiresAt),
    };
  });
}

/**
 * Resolves Cloudflare credentials for Alchemy deployment:
 * 1. Uses `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` directly when both are set in the environment.
 * 2. Otherwise issues short-lived credentials through Jive OIDC (`issueJiveCloudflareCredentials`).
 */
export function resolveCloudflareCredentials(input: IssueCredentialsInput): Effect.Effect<CloudflareCredentials, string> {
  const maybeToken = nonEmptyEnv(input.environment, CLOUDFLARE_API_TOKEN_ENV);
  const maybeAccountId = nonEmptyEnv(input.environment, CLOUDFLARE_ACCOUNT_ID_ENV);

  if (Option.isSome(maybeToken) && Option.isSome(maybeAccountId)) {
    return Effect.succeed({
      accountId: maybeAccountId.value,
      apiToken: maybeToken.value,
      source: "environment" as const,
      maybeExpiresAt: Option.none(),
    });
  }

  if (Option.isSome(maybeToken) && Option.isNone(maybeAccountId)) {
    return Effect.fail(`${CLOUDFLARE_API_TOKEN_ENV} is set, but ${CLOUDFLARE_ACCOUNT_ID_ENV} is missing.`);
  }

  if (Option.isNone(maybeToken) && Option.isSome(maybeAccountId)) {
    return Effect.fail(`${CLOUDFLARE_ACCOUNT_ID_ENV} is set, but ${CLOUDFLARE_API_TOKEN_ENV} is missing.`);
  }

  return issueJiveCloudflareCredentials(input);
}

/**
 * Polls Cloudflare D1 (`SELECT 1`) until a freshly issued Jive OIDC API token receives HTTP 200.
 * Freshly minted Cloudflare account tokens can return HTTP 403 / Authentication Error 10000 for several seconds
 * before propagating to D1, which otherwise causes Alchemy's `D1/ApplyMigrations` step to fail transiently.
 */
export function waitForD1Access(input: WaitForD1AccessInput): Effect.Effect<void, string> {
  return Effect.gen(function* () {
    if (!D1_DATABASE_ID_PATTERN.test(input.databaseId)) {
      return yield* Effect.fail(`Invalid D1 database ID "${input.databaseId}": expected alphanumeric characters and hyphens only.`);
    }

    const url = `https://api.cloudflare.com/client/v4/accounts/${input.accountId}/d1/database/${input.databaseId}/query`;
    const deadline = input.now() + input.timeoutMs;

    for (;;) {
      const maybeRefusal = yield* Effect.tryPromise({
        try: async () => {
          const response = await input.fetchFn(url, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
            headers: {
              Authorization: `Bearer ${input.apiToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ sql: "SELECT 1" }),
          });
          return response.status === 200 ? Option.none<string>() : Option.some(`HTTP ${response.status}`);
        },
        catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
      }).pipe(Effect.catch((message) => Effect.succeed(Option.some(message))));

      if (Option.isNone(maybeRefusal)) return;

      if (input.now() >= deadline || input.now() + input.intervalMs > deadline) {
        return yield* Effect.fail(
          `The deploy token never became usable for D1 database "${input.databaseId}": Cloudflare still refused it after ${input.timeoutMs / 1000}s (${maybeRefusal.value}).`,
        );
      }

      yield* Effect.log(
        `Cloudflare does not accept the new deploy token for D1 database "${input.databaseId}" yet (${maybeRefusal.value}); retrying in ${input.intervalMs / 1000}s.`,
      );
      yield* Effect.promise(() => input.sleep(input.intervalMs));
    }
  });
}

/**
 * Builds a clean child environment for `alchemy deploy`:
 * - Strips GitHub Actions OIDC request variables so the Alchemy process never sees ambient OIDC tokens.
 * - Injects `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `CI="true"`, and `ALCHEMY_STAGE`.
 */
export function buildAlchemyDeployEnv(
  baseEnvironment: Readonly<Record<string, string>>,
  credentials: CloudflareCredentials,
  stage: string,
): Readonly<Record<string, string>> {
  const withoutOidcToken = Record.remove(baseEnvironment, ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV);
  const withoutOidcUrl = Record.remove(withoutOidcToken, ACTIONS_ID_TOKEN_REQUEST_URL_ENV);
  return {
    ...withoutOidcUrl,
    CI: "true",
    [ALCHEMY_STAGE_ENV]: stage,
    [CLOUDFLARE_ACCOUNT_ID_ENV]: credentials.accountId,
    [CLOUDFLARE_API_TOKEN_ENV]: credentials.apiToken,
  };
}
