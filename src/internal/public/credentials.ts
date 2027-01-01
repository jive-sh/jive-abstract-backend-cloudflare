import { Array as Arr, Effect, Option, Order, Predicate, Record, Schema, pipe } from "effect";
import { D1_DATABASE_ID_PATTERN, DEFAULT_D1_READINESS_INTERVAL_MS, DEFAULT_D1_READINESS_TIMEOUT_MS } from "./manifest";

export { DEFAULT_D1_READINESS_INTERVAL_MS, DEFAULT_D1_READINESS_TIMEOUT_MS };

export const DEFAULT_JIVE_DIRECTORY_URL = "https://api.jive.sh";
export const CLOUDFLARE_API_TOKEN_ENV = "CLOUDFLARE_API_TOKEN";
export const CLOUDFLARE_ACCOUNT_ID_ENV = "CLOUDFLARE_ACCOUNT_ID";
export const ALCHEMY_STAGE_ENV = "ALCHEMY_STAGE";
/** @deprecated Hardcoded connection IDs are retired; cicd deploy resolves the repository's bound `backend-host.deployment` connection via organization CI sessions. */
export const JIVE_CLOUDFLARE_CONNECTION_ENV = "JIVE_CLOUDFLARE_CONNECTION";
export const JIVE_CLOUDFLARE_D1_READINESS_IDS_ENV = "JIVE_CLOUDFLARE_D1_READINESS_IDS";
export const JIVE_DIRECTORY_URL_ENV = "JIVE_DIRECTORY_URL";
export const JIVE_ORGANIZATION_HTTP_URL_ENV = "JIVE_ORGANIZATION_HTTP_URL";
export const ACTIONS_ID_TOKEN_REQUEST_URL_ENV = "ACTIONS_ID_TOKEN_REQUEST_URL";
export const ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";
export const GITHUB_REPOSITORY_ID_ENV = "GITHUB_REPOSITORY_ID";
export const GITHUB_ACTIONS_ENV = "GITHUB_ACTIONS";
export const CI_ENV = "CI";

export const CI_SESSION_PATH = "/ci/session";
export const BACKEND_HOST_PROVIDER = "backend-host";
export const DEPLOYMENT_RESOURCE = "deployment";

const CONVEX_CLOUD_ORIGIN_PATTERN = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.convex\.cloud$/;
const CONVEX_SITE_ORIGIN_PATTERN = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.convex\.site$/;
const CI_SESSION_TOKEN_PATTERN = /^jive_org_ci\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const CI_SESSION_HOLDER_PATTERN = /^(?:ci-job|repository):[1-9]\d*$/;
const NUMERIC_REPOSITORY_ID_PATTERN = /^[1-9]\d*$/;
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/;
const API_TOKEN_PATTERN = /^[\w-]+$/;
const CI_SESSION_MAX_LIFETIME_MS = 3_600_000;
const MAX_REASON_LENGTH = 512;

/** Credentials required by Alchemy (`@alchemy.run/cloudflare`) to deploy a Cloudflare stack. */
export interface CloudflareCredentials {
  readonly accountId: string;
  readonly apiToken: string;
  readonly source: "environment" | "jive-ci-session";
  readonly maybeExpiresAt: Option.Option<number>;
  readonly maybeConnectionId: Option.Option<string>;
}

/** Injectable HTTP fetch function signature for testability without live network requests. */
export type HttpFetch = (input: string | URL, init: RequestInit) => Promise<Response>;

/** Inputs to `issueJiveCloudflareCredentials` and `resolveCloudflareCredentials`. */
export interface IssueCredentialsInput {
  readonly organization: string;
  readonly stackName: string;
  readonly maybeDeploymentName: Option.Option<string>;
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

const ConvexHttpErrorSchema = Schema.Struct({
  code: Schema.NonEmptyString,
  message: Schema.String,
});

const ConvexErrorEnvelopeSchema = Schema.Struct({
  status: Schema.Literal("error"),
  errorMessage: Schema.String,
  errorData: Schema.OptionFromOptionalKey(Schema.Unknown),
});

const ConvexSuccessEnvelopeSchema = Schema.Struct({
  status: Schema.Literal("success"),
  value: Schema.Unknown,
});

const DirectoryUrlSchema = Schema.NonEmptyString.check(Schema.isPattern(CONVEX_CLOUD_ORIGIN_PATTERN));

const RefusalReasonSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});

const CiSessionReplySchema = Schema.Struct({
  status: Schema.Literal("authenticated"),
  sessionToken: Schema.NonEmptyString.check(Schema.isPattern(CI_SESSION_TOKEN_PATTERN)),
  expiresAt: Schema.Finite.check(Schema.isInt()),
  kind: Schema.Literals(["job", "ci-job"]),
  holder: Schema.NonEmptyString.check(Schema.isPattern(CI_SESSION_HOLDER_PATTERN)),
});

const DiscoveredResourceTypeSchema = Schema.Struct({
  name: Schema.NonEmptyString,
});

const DiscoveredProviderSchema = Schema.Struct({
  provider: Schema.NonEmptyString,
  resourceTypes: Schema.Array(DiscoveredResourceTypeSchema),
});

const DiscoveredConnectionSchema = Schema.Struct({
  ref: Schema.NonEmptyString,
  connector: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  mount: Schema.NonEmptyString,
  connectionId: Schema.NonEmptyString,
  enabled: Schema.OptionFromOptionalKey(
    Schema.Array(
      Schema.Struct({
        provider: Schema.NonEmptyString,
        resourceType: Schema.NonEmptyString,
      }),
    ),
  ),
});

const DiscoveredConnectorSchema = Schema.Struct({
  connector: Schema.NonEmptyString,
  mount: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  providers: Schema.Array(DiscoveredProviderSchema),
  connections: Schema.Array(DiscoveredConnectionSchema),
});

const ProviderDefaultSchema = Schema.Struct({
  provider: Schema.NonEmptyString,
  ref: Schema.NonEmptyString,
  connector: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  mount: Schema.NonEmptyString,
  connectionId: Schema.NonEmptyString,
  source: Schema.Literals(["configured", "first-connected"]),
});

const DiscoveredBindingSchema = Schema.Struct({
  scopeKind: Schema.Literals(["repository", "workflow"]),
  scopeId: Schema.NonEmptyString,
  provider: Schema.NonEmptyString,
  resource: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  ref: Schema.NonEmptyString,
  connectionId: Schema.NonEmptyString,
  unavailable: Schema.OptionFromOptionalKey(Schema.Literal(true)),
});

/** Decoded subset of an organization's `connectors:discover` catalog needed to resolve `backend-host.deployment` bindings. */
export const DiscoveredCatalogSchema = Schema.Struct({
  status: Schema.Literal("discovered"),
  organization: Schema.NonEmptyString,
  connectors: Schema.Array(DiscoveredConnectorSchema),
  defaults: Schema.Record(Schema.String, ProviderDefaultSchema),
  bindings: Schema.Array(DiscoveredBindingSchema),
});

/** Decoded organization connector discovery catalog. */
export type DiscoveredCatalog = typeof DiscoveredCatalogSchema.Type;

type DiscoveredConnector = typeof DiscoveredConnectorSchema.Type;
type DiscoveredConnection = typeof DiscoveredConnectionSchema.Type;
type DiscoveredBinding = typeof DiscoveredBindingSchema.Type;

const IssueRefusalSchema = Schema.Struct({
  status: Schema.Literals(["refused", "unavailable"]),
  reason: Schema.String,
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

function sanitizeReason(reason: string): string {
  const cleaned = reason.replace(/[\r\n]+/g, " ").trim();
  return cleaned.length > MAX_REASON_LENGTH ? `${cleaned.slice(0, MAX_REASON_LENGTH)}...` : cleaned;
}

function repeatsCredential(value: unknown, credentials: ReadonlyArray<string>): boolean {
  const active = credentials.filter((credential) => credential.length > 0);
  if (active.length === 0) return false;
  const check = (node: unknown): boolean => {
    if (typeof node === "string") {
      return active.some((credential) => node.includes(credential));
    }
    if (Array.isArray(node)) {
      return node.some((entry) => check(entry));
    }
    if (Predicate.isObject(node)) {
      return Object.entries(node).some(([key, entry]) => check(key) || check(entry));
    }
    return false;
  };
  return check(value);
}

function extractConvexErrorReason(maybeErrorData: Option.Option<unknown>, fallback: string): string {
  return pipe(
    maybeErrorData,
    Option.flatMap((data) => {
      if (typeof data === "string") return Option.some(data);
      if (Predicate.isObject(data) && Predicate.hasProperty(data, "message") && typeof data.message === "string") {
        return Option.some(data.message);
      }
      return Option.none<string>();
    }),
    Option.filter((message) => message.trim().length > 0),
    Option.getOrElse(() => fallback),
  );
}

function parseHttpsUrl(raw: string, label: string): Effect.Effect<URL, string> {
  if (!URL.canParse(raw)) {
    return Effect.fail(`${label} is not a valid HTTPS URL.`);
  }
  const parsed = new URL(raw);
  if (parsed.protocol !== "https:") {
    return Effect.fail(`${label} must use HTTPS.`);
  }
  return Effect.succeed(parsed);
}

/** True when both `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set and non-empty. */
export function hasEnvironmentCloudflareCredentials(env: Readonly<Record<string, string>>): boolean {
  return Option.isSome(nonEmptyEnv(env, CLOUDFLARE_API_TOKEN_ENV)) && Option.isSome(nonEmptyEnv(env, CLOUDFLARE_ACCOUNT_ID_ENV));
}

/**
 * True when running inside a CI environment (`GITHUB_ACTIONS=true`, `CI=true`/`1`, or GitHub Actions OIDC request
 * variables are present). Static `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` fallback is refused in CI.
 */
export function isCiEnvironment(env: Readonly<Record<string, string>>): boolean {
  const maybeGithubActions = nonEmptyEnv(env, GITHUB_ACTIONS_ENV);
  if (Option.contains(maybeGithubActions, "true")) return true;
  const maybeCi = nonEmptyEnv(env, CI_ENV);
  if (Option.isSome(maybeCi)) {
    const normalized = maybeCi.value.toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
  }
  return Option.isSome(nonEmptyEnv(env, ACTIONS_ID_TOKEN_REQUEST_URL_ENV)) || Option.isSome(nonEmptyEnv(env, ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV));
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

function requestRawJson(input: {
  readonly url: URL;
  readonly maybeBearer: Option.Option<string>;
  readonly maybeBody: Option.Option<Readonly<Record<string, unknown>>>;
  readonly fetchFn: HttpFetch;
  readonly withheldCredentials: ReadonlyArray<string>;
}): Effect.Effect<{ readonly status: number; readonly ok: boolean; readonly body: unknown }, string> {
  return Effect.gen(function* () {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...Option.match(input.maybeBearer, {
        onNone: () => ({}),
        onSome: (bearer) => ({ Authorization: `Bearer ${bearer}` }),
      }),
    };
    const init: RequestInit = Option.match(input.maybeBody, {
      onNone: () => ({
        redirect: "error" as const,
        signal: AbortSignal.timeout(30_000),
        headers,
      }),
      onSome: (body) => ({
        method: "POST",
        redirect: "error" as const,
        signal: AbortSignal.timeout(30_000),
        headers,
        body: JSON.stringify(body),
      }),
    });
    const response = yield* Effect.tryPromise({
      try: () => input.fetchFn(input.url, init),
      catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    });
    const body = yield* Effect.tryPromise({
      try: async () => {
        const parsed: unknown = await response.json();
        return parsed;
      },
      catch: () => `Unexpected non-JSON response from ${input.url.host} (HTTP ${response.status}).`,
    });
    if (repeatsCredential(body, input.withheldCredentials)) {
      return yield* Effect.fail(`The server at ${input.url.host} returned a credential in its reply.`);
    }
    return { status: response.status, ok: response.ok, body };
  });
}

function requestConvexFunction(input: {
  readonly deploymentUrl: string;
  readonly kind: "query" | "action";
  readonly path: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly maybeBearer: Option.Option<string>;
  readonly fetchFn: HttpFetch;
  readonly withheldCredentials: ReadonlyArray<string>;
}): Effect.Effect<unknown, string> {
  return Effect.gen(function* () {
    const url = new URL(`/api/${input.kind}`, input.deploymentUrl);
    const reply = yield* requestRawJson({
      url,
      maybeBearer: input.maybeBearer,
      maybeBody: Option.some({
        path: input.path,
        args: input.args,
        format: "convex_encoded_json",
      }),
      fetchFn: input.fetchFn,
      withheldCredentials: input.withheldCredentials,
    });

    const maybeHttpError = Schema.decodeUnknownOption(ConvexHttpErrorSchema)(reply.body);
    if (Option.isSome(maybeHttpError)) {
      return yield* Effect.fail(`Convex returned HTTP ${reply.status} for ${input.path}: ${sanitizeReason(maybeHttpError.value.message)}`);
    }

    const maybeConvexError = Schema.decodeUnknownOption(ConvexErrorEnvelopeSchema)(reply.body);
    if (Option.isSome(maybeConvexError)) {
      const reason = extractConvexErrorReason(maybeConvexError.value.errorData, maybeConvexError.value.errorMessage);
      return yield* Effect.fail(`${input.path} failed at ${url.host}: ${sanitizeReason(reason)}`);
    }

    if (!reply.ok) {
      return yield* Effect.fail(`${input.path} failed at ${url.host} (HTTP ${reply.status}).`);
    }

    const envelope = yield* pipe(
      Schema.decodeUnknownEffect(ConvexSuccessEnvelopeSchema)(reply.body),
      Effect.mapError(() => `${input.path} returned an unexpected Convex response from ${url.host}.`),
    );
    return envelope.value;
  });
}

function connectorProvidesDeployment(connector: DiscoveredConnector): boolean {
  return connector.providers.some(
    (entry) => entry.provider === BACKEND_HOST_PROVIDER && entry.resourceTypes.some((resourceType) => resourceType.name === DEPLOYMENT_RESOURCE),
  );
}

function connectionHasDeploymentEnabled(connection: DiscoveredConnection): boolean {
  if (Option.isNone(connection.enabled)) return true;
  return connection.enabled.value.some((entry) => entry.provider === BACKEND_HOST_PROVIDER && entry.resourceType === DEPLOYMENT_RESOURCE);
}

function findActiveConnectionById(
  catalog: DiscoveredCatalog,
  connectionId: string,
): Option.Option<{ readonly connector: DiscoveredConnector; readonly connection: DiscoveredConnection }> {
  for (const connector of catalog.connectors) {
    for (const connection of connector.connections) {
      if (connection.connectionId === connectionId) {
        return Option.some({ connector, connection });
      }
    }
  }
  return Option.none();
}

function bindingRank(binding: DiscoveredBinding): number {
  const scopePenalty = binding.scopeId.includes("/") ? 2 : 0;
  const resourcePenalty = Option.contains(binding.resource, DEPLOYMENT_RESOURCE) ? 0 : 1;
  return scopePenalty + resourcePenalty;
}

/**
 * Resolves the `backend-host.deployment` connection ID for a CI job from an organization's `connectors:discover`
 * catalog, mirroring `jive-abstract-organization`'s binding precedence:
 * 1. Repository binding for `backend-host.deployment` (or provider-wide `backend-host`): immutable repo ID beats
 *    `owner/name`, exact `deployment` resource beats provider-wide. Fails closed on unavailable/disconnected bindings
 *    (never substituting a replacement account with the same nickname) or ambiguous ties.
 * 2. Organization default for `backend-host` when that active connection provides and enables `backend-host.deployment`.
 * 3. The sole active connection providing and enabling `backend-host.deployment` (fails closed if zero or multiple).
 */
export function resolveDeploymentConnectionId(catalog: DiscoveredCatalog): Effect.Effect<string, string> {
  const matchingBindings = catalog.bindings.filter(
    (binding) =>
      binding.scopeKind === "repository" &&
      binding.provider === BACKEND_HOST_PROVIDER &&
      (Option.isNone(binding.resource) || Option.contains(binding.resource, DEPLOYMENT_RESOURCE)),
  );

  if (matchingBindings.length > 0) {
    const ranked = Arr.sortWith(matchingBindings, bindingRank, Order.Number);
    const maybeBest = Arr.head(ranked);
    if (Option.isSome(maybeBest)) {
      const bestRank = bindingRank(maybeBest.value);
      const topBindings = ranked.filter((binding) => bindingRank(binding) === bestRank);
      const distinctConnectionIds = Arr.dedupe(topBindings.map((binding) => binding.connectionId));
      if (distinctConnectionIds.length > 1) {
        return Effect.fail(
          `Ambiguous repository bindings for ${BACKEND_HOST_PROVIDER}.${DEPLOYMENT_RESOURCE} on "${catalog.organization}": ${distinctConnectionIds.join(", ")}.`,
        );
      }

      const bound = maybeBest.value;
      if (Option.contains(bound.unavailable, true)) {
        return Effect.fail(
          `Bound connection "${bound.ref}" (${bound.connectionId}) for repository "${bound.scopeId}" is not active on "${catalog.organization}".`,
        );
      }

      // Only the exact original connectionId satisfies a repository binding; a reused ref/nickname cannot substitute.
      const maybeActive = findActiveConnectionById(catalog, bound.connectionId);
      if (Option.isNone(maybeActive)) {
        return Effect.fail(
          `Bound connection "${bound.ref}" (${bound.connectionId}) for repository "${bound.scopeId}" is not active on "${catalog.organization}".`,
        );
      }

      if (!connectorProvidesDeployment(maybeActive.value.connector)) {
        return Effect.fail(
          `Bound connection "${bound.ref}" (${bound.connectionId}) does not provide ${BACKEND_HOST_PROVIDER}.${DEPLOYMENT_RESOURCE} on "${catalog.organization}".`,
        );
      }

      if (!connectionHasDeploymentEnabled(maybeActive.value.connection)) {
        return Effect.fail(
          `Bound connection "${bound.ref}" (${bound.connectionId}) does not have ${BACKEND_HOST_PROVIDER}.${DEPLOYMENT_RESOURCE} enabled on "${catalog.organization}".`,
        );
      }

      return Effect.succeed(maybeActive.value.connection.connectionId);
    }
  }

  const maybeProviderDefault = Record.get(catalog.defaults, BACKEND_HOST_PROVIDER);
  if (Option.isSome(maybeProviderDefault)) {
    const maybeDefaultActive = findActiveConnectionById(catalog, maybeProviderDefault.value.connectionId);
    if (
      Option.isSome(maybeDefaultActive) &&
      connectorProvidesDeployment(maybeDefaultActive.value.connector) &&
      connectionHasDeploymentEnabled(maybeDefaultActive.value.connection)
    ) {
      return Effect.succeed(maybeDefaultActive.value.connection.connectionId);
    }
  }

  const eligibleConnections: Array<string> = [];
  for (const connector of catalog.connectors) {
    if (!connectorProvidesDeployment(connector)) continue;
    for (const connection of connector.connections) {
      if (connectionHasDeploymentEnabled(connection)) {
        eligibleConnections.push(connection.connectionId);
      }
    }
  }

  const uniqueEligible = Arr.dedupe(eligibleConnections);
  if (uniqueEligible.length === 1) {
    const maybeOnly = Arr.head(uniqueEligible);
    if (Option.isSome(maybeOnly)) {
      return Effect.succeed(maybeOnly.value);
    }
  }

  if (uniqueEligible.length > 1) {
    return Effect.fail(
      `Multiple active connections provide ${BACKEND_HOST_PROVIDER}.${DEPLOYMENT_RESOURCE} on "${catalog.organization}" (${uniqueEligible.join(", ")}); bind this repository to a specific connection in the organization.`,
    );
  }

  return Effect.fail(
    `No active connection provides ${BACKEND_HOST_PROVIDER}.${DEPLOYMENT_RESOURCE} on "${catalog.organization}". Connect a Cloudflare backend-host connector and bind it to this repository.`,
  );
}

/**
 * Issues short-lived Cloudflare deployment credentials (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`)
 * through Jive's organization CI session flow (`POST /ci/session` -> `connectors:discover` binding resolution for
 * `backend-host.deployment` -> `connectors:issue` with `permission: "deploy"`).
 */
export function issueJiveCloudflareCredentials(input: IssueCredentialsInput): Effect.Effect<CloudflareCredentials, string> {
  return Effect.gen(function* () {
    const grantInstance = Option.getOrElse(input.maybeDeploymentName, () => input.stackName);

    const maybeLegacyConnectionEnv = nonEmptyEnv(input.environment, JIVE_CLOUDFLARE_CONNECTION_ENV);
    if (Option.isSome(maybeLegacyConnectionEnv)) {
      yield* Effect.logWarning(
        `${JIVE_CLOUDFLARE_CONNECTION_ENV} is deprecated and ignored: deploy now resolves the repository's bound ${BACKEND_HOST_PROVIDER}.${DEPLOYMENT_RESOURCE} connection through organization CI sessions.`,
      );
    }

    // Validate pinned org origin and repository ID BEFORE requesting any GitHub Actions OIDC token.
    const maybePinnedHttpOrigin = nonEmptyEnv(input.environment, JIVE_ORGANIZATION_HTTP_URL_ENV);
    let maybeResolvedOrgEndpoints: Option.Option<{ readonly httpOrigin: string; readonly deploymentUrl: string }> = Option.none();
    if (Option.isSome(maybePinnedHttpOrigin)) {
      if (!CONVEX_SITE_ORIGIN_PATTERN.test(maybePinnedHttpOrigin.value)) {
        return yield* Effect.fail(
          `Invalid ${JIVE_ORGANIZATION_HTTP_URL_ENV}: expected an exact https://<deployment>.convex.site origin without path, query, or credentials.`,
        );
      }
      const httpOrigin = maybePinnedHttpOrigin.value;
      const deploymentUrl = httpOrigin.replace(/\.convex\.site$/, ".convex.cloud");
      maybeResolvedOrgEndpoints = Option.some({ httpOrigin, deploymentUrl });
    }

    const maybeRepositoryId = nonEmptyEnv(input.environment, GITHUB_REPOSITORY_ID_ENV);
    if (Option.isSome(maybeRepositoryId) && !NUMERIC_REPOSITORY_ID_PATTERN.test(maybeRepositoryId.value)) {
      return yield* Effect.fail(`Invalid ${GITHUB_REPOSITORY_ID_ENV}: expected a positive numeric GitHub repository ID.`);
    }

    const maybeTokenUrl = nonEmptyEnv(input.environment, ACTIONS_ID_TOKEN_REQUEST_URL_ENV);
    const maybeTokenSecret = nonEmptyEnv(input.environment, ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV);
    if (Option.isNone(maybeTokenUrl) || Option.isNone(maybeTokenSecret)) {
      return yield* Effect.fail(
        `Missing ${ACTIONS_ID_TOKEN_REQUEST_URL_ENV} / ${ACTIONS_ID_TOKEN_REQUEST_TOKEN_ENV}: deploy from a signed GitHub Actions job with id-token: write.`,
      );
    }
    const parsedOidcBaseUrl = yield* parseHttpsUrl(maybeTokenUrl.value, ACTIONS_ID_TOKEN_REQUEST_URL_ENV);

    const requestIdentity = (audience: string): Effect.Effect<string, string> =>
      Effect.gen(function* () {
        const oidcUrl = new URL(parsedOidcBaseUrl.toString());
        oidcUrl.searchParams.set("audience", audience);
        const reply = yield* requestRawJson({
          url: oidcUrl,
          maybeBearer: Option.some(maybeTokenSecret.value),
          maybeBody: Option.none(),
          fetchFn: input.fetchFn,
          withheldCredentials: [maybeTokenSecret.value],
        });
        if (!reply.ok) {
          return yield* Effect.fail(`GitHub Actions OIDC token request failed at ${oidcUrl.host} (HTTP ${reply.status}).`);
        }
        const decoded = yield* pipe(
          Schema.decodeUnknownEffect(IdentityResponseSchema)(reply.body),
          Effect.mapError(() => "Missing GitHub Actions identity token in OIDC response."),
        );
        return decoded.value;
      });

    let orgEndpoints: { readonly httpOrigin: string; readonly deploymentUrl: string };
    if (Option.isSome(maybeResolvedOrgEndpoints)) {
      orgEndpoints = maybeResolvedOrgEndpoints.value;
    } else {
      const directoryUrlRaw = Option.getOrElse(nonEmptyEnv(input.environment, JIVE_DIRECTORY_URL_ENV), () => DEFAULT_JIVE_DIRECTORY_URL);
      const parsedDirectoryUrl = yield* parseHttpsUrl(directoryUrlRaw, JIVE_DIRECTORY_URL_ENV);
      const directoryOrigin = parsedDirectoryUrl.origin;
      const directoryToken = yield* requestIdentity(directoryUrlRaw);
      const directoryValue = yield* requestConvexFunction({
        deploymentUrl: directoryOrigin,
        kind: "query",
        path: "organizationBuildPlan:authenticatedUrl",
        args: { name: input.organization },
        maybeBearer: Option.some(directoryToken),
        fetchFn: input.fetchFn,
        withheldCredentials: [directoryToken],
      });
      const deploymentUrl = yield* pipe(
        Schema.decodeUnknownEffect(DirectoryUrlSchema)(directoryValue),
        Effect.mapError(() => `Jive directory could not resolve the organization server for "${input.organization}".`),
      );
      orgEndpoints = {
        deploymentUrl,
        httpOrigin: deploymentUrl.replace(/\.convex\.cloud$/, ".convex.site"),
      };
    }

    // 1. Exchange one GitHub Actions OIDC token for a stateless organization CI session (`POST /ci/session`).
    const orgToken = yield* requestIdentity(`jive-organization:${input.organization}`);
    const sessionUrl = new URL(CI_SESSION_PATH, orgEndpoints.httpOrigin);
    const sessionReply = yield* requestRawJson({
      url: sessionUrl,
      maybeBearer: Option.some(orgToken),
      maybeBody: Option.some({}),
      fetchFn: input.fetchFn,
      withheldCredentials: [orgToken],
    });

    const maybeSessionRefusal = Schema.decodeUnknownOption(RefusalReasonSchema)(sessionReply.body);
    if (Option.isSome(maybeSessionRefusal)) {
      return yield* Effect.fail(`Organization CI session refused for "${input.organization}": ${sanitizeReason(maybeSessionRefusal.value.reason)}`);
    }
    if (!sessionReply.ok) {
      return yield* Effect.fail(`Organization CI session exchange failed at ${sessionUrl.host} (HTTP ${sessionReply.status}).`);
    }

    const session = yield* pipe(
      Schema.decodeUnknownEffect(CiSessionReplySchema)(sessionReply.body),
      Effect.mapError(() => `Organization "${input.organization}" did not return a valid CI session.`),
    );

    if (session.sessionToken.includes(orgToken)) {
      return yield* Effect.fail(`Organization "${input.organization}" returned an invalid CI session token.`);
    }
    if (session.kind !== "job") {
      return yield* Effect.fail(
        `Organization CI session exchange returned a "${session.kind}" session (${session.holder}); deploying requires a deploy job ("job") in a GitHub Actions environment.`,
      );
    }
    if (Option.isSome(maybeRepositoryId) && session.holder !== `repository:${maybeRepositoryId.value}`) {
      return yield* Effect.fail(`Organization CI session holder "${session.holder}" does not match repository:${maybeRepositoryId.value}.`);
    }
    const now = input.now();
    if (session.expiresAt <= now) {
      return yield* Effect.fail(`Organization "${input.organization}" returned an already-expired CI session.`);
    }
    if (session.expiresAt > now + CI_SESSION_MAX_LIFETIME_MS) {
      return yield* Effect.fail(`Organization "${input.organization}" returned a CI session exceeding the maximum 1-hour lifetime.`);
    }

    const withheld = [orgToken, session.sessionToken];

    // 2. Discover the organization's connectors & repository bindings via `connectors:discover`.
    const discoverRaw = yield* requestConvexFunction({
      deploymentUrl: orgEndpoints.deploymentUrl,
      kind: "query",
      path: "connectors:discover",
      args: { sessionToken: session.sessionToken },
      maybeBearer: Option.none(),
      fetchFn: input.fetchFn,
      withheldCredentials: withheld,
    });

    const maybeDiscoverRefusal = Schema.decodeUnknownOption(RefusalReasonSchema)(discoverRaw);
    if (Option.isSome(maybeDiscoverRefusal)) {
      return yield* Effect.fail(`Connector discovery refused by "${input.organization}": ${sanitizeReason(maybeDiscoverRefusal.value.reason)}`);
    }

    const catalog = yield* pipe(
      Schema.decodeUnknownEffect(DiscoveredCatalogSchema)(discoverRaw),
      Effect.mapError(() => `Organization "${input.organization}" returned an unreadable connector discovery catalog.`),
    );
    if (catalog.organization !== input.organization) {
      return yield* Effect.fail(`Organization server returned connector catalog for "${catalog.organization}" instead of "${input.organization}".`);
    }

    const resolvedConnectionId = yield* resolveDeploymentConnectionId(catalog);

    // 3. Issue short-lived Cloudflare deploy credentials via `connectors:issue` using the CI session token.
    const issueRaw = yield* requestConvexFunction({
      deploymentUrl: orgEndpoints.deploymentUrl,
      kind: "action",
      path: "connectors:issue",
      args: {
        connection: resolvedConnectionId,
        grant: {
          resourceType: DEPLOYMENT_RESOURCE,
          instance: grantInstance,
          permission: "deploy",
        },
        sessionToken: session.sessionToken,
      },
      maybeBearer: Option.none(),
      fetchFn: input.fetchFn,
      withheldCredentials: withheld,
    });

    const maybeIssueRefusal = Schema.decodeUnknownOption(IssueRefusalSchema)(issueRaw);
    if (Option.isSome(maybeIssueRefusal)) {
      return yield* Effect.fail(`Jive deployment ${maybeIssueRefusal.value.status} for ${grantInstance}. ${sanitizeReason(maybeIssueRefusal.value.reason)}`);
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
      source: "jive-ci-session" as const,
      maybeExpiresAt: Option.some(issued.expiresAt),
      maybeConnectionId: Option.some(resolvedConnectionId),
    };
  });
}

/**
 * Resolves Cloudflare credentials for Alchemy deployment:
 * 1. In CI (`GITHUB_ACTIONS=true`, `CI=true`/`1`, or GitHub Actions OIDC env vars present), static
 *    `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` fallback is retired and refused; credentials are always issued
 *    through Jive organization CI sessions (`issueJiveCloudflareCredentials`).
 * 2. Outside CI (local developer shells), explicit `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` environment
 *    variables are accepted for local deployments.
 */
export function resolveCloudflareCredentials(input: IssueCredentialsInput): Effect.Effect<CloudflareCredentials, string> {
  const maybeToken = nonEmptyEnv(input.environment, CLOUDFLARE_API_TOKEN_ENV);
  const maybeAccountId = nonEmptyEnv(input.environment, CLOUDFLARE_ACCOUNT_ID_ENV);

  if (isCiEnvironment(input.environment)) {
    if (Option.isSome(maybeToken) || Option.isSome(maybeAccountId)) {
      return Effect.fail(
        `Static ${CLOUDFLARE_API_TOKEN_ENV} / ${CLOUDFLARE_ACCOUNT_ID_ENV} credentials are retired and not permitted in CI. Remove static Cloudflare secrets and deploy through Jive organization CI sessions.`,
      );
    }
    return issueJiveCloudflareCredentials(input);
  }

  if (Option.isSome(maybeToken) && Option.isSome(maybeAccountId)) {
    return Effect.succeed({
      accountId: maybeAccountId.value,
      apiToken: maybeToken.value,
      source: "environment" as const,
      maybeExpiresAt: Option.none(),
      maybeConnectionId: Option.none(),
    });
  }

  if (Option.isSome(maybeToken) && Option.isNone(maybeAccountId)) {
    return Effect.fail(`${CLOUDFLARE_API_TOKEN_ENV} is set, but ${CLOUDFLARE_ACCOUNT_ID_ENV} is missing.`);
  }

  if (Option.isNone(maybeToken) && Option.isSome(maybeAccountId)) {
    return Effect.fail(`${CLOUDFLARE_ACCOUNT_ID_ENV} is set, but ${CLOUDFLARE_API_TOKEN_ENV} is missing.`);
  }

  return Effect.fail(
    `Missing Cloudflare deployment credentials: deploy from a signed GitHub Actions job with id-token: write (organization CI session), or set local-only ${CLOUDFLARE_API_TOKEN_ENV} and ${CLOUDFLARE_ACCOUNT_ID_ENV} outside CI.`,
  );
}

/**
 * Polls Cloudflare D1 (`SELECT 1`) until a freshly issued deploy API token receives HTTP 200.
 * Freshly minted Cloudflare account tokens can return transient HTTP 401 or HTTP 403 / Authentication Error 10000 for
 * several seconds before propagating to D1, which otherwise causes Alchemy's `D1/ApplyMigrations` step to fail.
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
