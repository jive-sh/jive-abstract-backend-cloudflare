import * as AlchemyState from "alchemy/State";
import { Array as Arr, Effect, Layer, Option, Predicate, Record, Schema } from "effect";
import { currentEnvironment } from "jive-abstract-library";
import {
  CLOUDFLARE_ACCOUNT_ID_ENV,
  CLOUDFLARE_API_TOKEN_ENV,
  DEFAULT_D1_READINESS_INTERVAL_MS,
  DEFAULT_D1_READINESS_TIMEOUT_MS,
  type HttpFetch,
} from "./credentials";
import { D1_DATABASE_ID_PATTERN } from "./manifest";

/** Default Cloudflare D1 database name used to persist Alchemy stack state across ephemeral CI runs. */
export const DEFAULT_D1_STATE_DATABASE_NAME = "jive-alchemy-state";

/** Optional environment variable overriding the Cloudflare D1 database name used for Alchemy state storage. */
export const JIVE_ALCHEMY_STATE_D1_NAME_ENV = "JIVE_ALCHEMY_STATE_D1_NAME";

/** Optional environment variable pinning the Cloudflare D1 database UUID used for Alchemy state storage. */
export const JIVE_ALCHEMY_STATE_D1_ID_ENV = "JIVE_ALCHEMY_STATE_D1_ID";

const CLOUDFLARE_API_BASE_URL = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/;
const D1_DATABASE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/i;
const D1_ALREADY_EXISTS_ERROR_CODE = 7406;
const MAX_D1_LIST_PAGES = 50;

const RESOURCE_STATUSES: ReadonlySet<string> = new Set(["creating", "created", "updating", "updated", "deleting", "replacing", "replaced"]);

const CREATE_RESOURCE_STATE_TABLE_SQL = [
  "CREATE TABLE IF NOT EXISTS alchemy_resource_state (",
  "  stack TEXT NOT NULL,",
  "  stage TEXT NOT NULL,",
  "  fqn TEXT NOT NULL,",
  "  status TEXT NOT NULL DEFAULT '',",
  "  data TEXT NOT NULL,",
  "  updated_at INTEGER NOT NULL,",
  "  PRIMARY KEY (stack, stage, fqn)",
  ")",
].join("\n");

const CREATE_STACK_OUTPUT_TABLE_SQL = [
  "CREATE TABLE IF NOT EXISTS alchemy_stack_output (",
  "  stack TEXT NOT NULL,",
  "  stage TEXT NOT NULL,",
  "  data TEXT NOT NULL,",
  "  updated_at INTEGER NOT NULL,",
  "  PRIMARY KEY (stack, stage)",
  ")",
].join("\n");

const LIST_STACKS_SQL = "SELECT DISTINCT stack FROM alchemy_resource_state UNION SELECT DISTINCT stack FROM alchemy_stack_output ORDER BY stack";
const LIST_STAGES_SQL = [
  "SELECT DISTINCT stage FROM alchemy_resource_state WHERE stack = ?",
  "UNION",
  "SELECT DISTINCT stage FROM alchemy_stack_output WHERE stack = ?",
  "ORDER BY stage",
].join(" ");
const SELECT_RESOURCE_SQL = "SELECT data FROM alchemy_resource_state WHERE stack = ? AND stage = ? AND fqn = ?";
const SELECT_REPLACED_SQL = "SELECT data FROM alchemy_resource_state WHERE stack = ? AND stage = ? AND status = 'replaced' ORDER BY fqn";
const DELETE_RESOURCE_SQL = "DELETE FROM alchemy_resource_state WHERE stack = ? AND stage = ? AND fqn = ?";
const DELETE_STACK_RESOURCES_SQL = "DELETE FROM alchemy_resource_state WHERE stack = ?";
const DELETE_STACK_OUTPUTS_SQL = "DELETE FROM alchemy_stack_output WHERE stack = ?";
const DELETE_STAGE_RESOURCES_SQL = "DELETE FROM alchemy_resource_state WHERE stack = ? AND stage = ?";
const DELETE_STAGE_OUTPUT_SQL = "DELETE FROM alchemy_stack_output WHERE stack = ? AND stage = ?";
const LIST_RESOURCES_SQL = "SELECT fqn FROM alchemy_resource_state WHERE stack = ? AND stage = ? ORDER BY fqn";
const SELECT_STACK_OUTPUT_SQL = "SELECT data FROM alchemy_stack_output WHERE stack = ? AND stage = ?";
const UPSERT_RESOURCE_STATE_SQL = [
  "INSERT INTO alchemy_resource_state (stack, stage, fqn, status, data, updated_at)",
  "VALUES (?, ?, ?, ?, ?, ?)",
  "ON CONFLICT (stack, stage, fqn) DO UPDATE",
  "  SET status = excluded.status, data = excluded.data, updated_at = excluded.updated_at",
].join("\n");
const UPSERT_STACK_OUTPUT_SQL = [
  "INSERT INTO alchemy_stack_output (stack, stage, data, updated_at)",
  "VALUES (?, ?, ?, ?)",
  "ON CONFLICT (stack, stage) DO UPDATE",
  "  SET data = excluded.data, updated_at = excluded.updated_at",
].join("\n");

/** Configuration options for `cloudflareD1State` and `makeCloudflareD1StateService`. */
export interface CloudflareD1StateOptions {
  readonly maybeAccountId: Option.Option<string>;
  readonly maybeApiToken: Option.Option<string>;
  readonly maybeDatabaseName: Option.Option<string>;
  readonly maybeDatabaseId: Option.Option<string>;
  readonly maybeEnvironment: Option.Option<Readonly<Record<string, string>>>;
  readonly apiBaseUrl: string;
  readonly retryTimeoutMs: number;
  readonly retryIntervalMs: number;
  readonly fetchFn: HttpFetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

const defaultFetch: HttpFetch = (input, init) => fetch(input, init);
const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolveTimer) => {
    setTimeout(resolveTimer, ms);
  });

/** Default options for `cloudflareD1State`: resolves credentials from environment and retries transient D1 auth/network failures for up to 60s. */
export const DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS: CloudflareD1StateOptions = {
  maybeAccountId: Option.none(),
  maybeApiToken: Option.none(),
  maybeDatabaseName: Option.none(),
  maybeDatabaseId: Option.none(),
  maybeEnvironment: Option.none(),
  apiBaseUrl: CLOUDFLARE_API_BASE_URL,
  retryTimeoutMs: DEFAULT_D1_READINESS_TIMEOUT_MS,
  retryIntervalMs: DEFAULT_D1_READINESS_INTERVAL_MS,
  fetchFn: defaultFetch,
  sleep: defaultSleep,
  now: () => Date.now(),
};

const D1ErrorEntrySchema = Schema.Struct({
  code: Schema.OptionFromOptionalKey(Schema.Number),
  message: Schema.OptionFromOptionalKey(Schema.String),
});

const D1DatabaseSummarySchema = Schema.Struct({
  uuid: Schema.NonEmptyString,
  name: Schema.String,
});

const D1ResultInfoSchema = Schema.Struct({
  page: Schema.OptionFromOptionalKey(Schema.Number),
  total_pages: Schema.OptionFromOptionalKey(Schema.Number),
});

const D1ListResponseSchema = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Array(D1DatabaseSummarySchema))),
  result_info: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(D1ResultInfoSchema)),
  errors: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Array(D1ErrorEntrySchema))),
});

const D1CreateResponseSchema = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(D1DatabaseSummarySchema)),
  errors: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Array(D1ErrorEntrySchema))),
});

const D1QueryStatementResultSchema = Schema.Struct({
  success: Schema.OptionFromOptionalKey(Schema.Boolean),
  results: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Array(Schema.Record(Schema.String, Schema.Unknown)))),
});

const D1QueryResponseSchema = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Array(D1QueryStatementResultSchema))),
  errors: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Array(D1ErrorEntrySchema))),
});

const D1ErrorEnvelopeSchema = Schema.Struct({
  errors: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Array(D1ErrorEntrySchema))),
});

type D1SqlParam = string | number | boolean;
type D1Row = Readonly<Record<string, unknown>>;
type D1Rows = ReadonlyArray<D1Row>;

interface ResolvedD1StateConfig {
  readonly accountId: string;
  readonly apiToken: string;
  readonly databaseName: string;
  readonly maybeDatabaseId: Option.Option<string>;
}

interface StackStageKey {
  readonly stack: string;
  readonly stage: string;
}

interface ResourceKey extends StackStageKey {
  readonly fqn: string;
}

interface D1HttpResponse {
  readonly status: number;
  readonly text: string;
}

function stateError(message: string, maybeStatus: Option.Option<number> = Option.none()): AlchemyState.StateStoreError {
  return Option.match(maybeStatus, {
    onNone: () => new AlchemyState.StateStoreError({ message }),
    onSome: (status) => new AlchemyState.StateStoreError({ message, http: { status } }),
  });
}

function nonEmpty(maybeValue: Option.Option<string>): Option.Option<string> {
  const maybeTrimmed = Option.map(maybeValue, (entry) => entry.trim());
  return Option.filter(maybeTrimmed, (entry) => entry.length > 0);
}

function nonEmptyEnv(env: Readonly<Record<string, string>>, key: string): Option.Option<string> {
  return nonEmpty(Record.get(env, key));
}

function extractErrors(rawText: string): ReadonlyArray<typeof D1ErrorEntrySchema.Type> {
  const maybeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(D1ErrorEnvelopeSchema))(rawText);
  const maybeErrors = Option.flatMap(maybeEnvelope, (envelope) => Option.flatten(envelope.errors));
  return Option.getOrElse(maybeErrors, () => []);
}

function formatD1ErrorDetail(rawText: string, status: number): string {
  const maybeFirst = Arr.head(extractErrors(rawText));
  return Option.match(maybeFirst, {
    onNone: () => `HTTP ${status}`,
    onSome: (entry) => {
      const codePrefix = Option.match(entry.code, { onNone: () => "", onSome: (code) => `[${code}] ` });
      const msg = Option.getOrElse(entry.message, () => `HTTP ${status}`).slice(0, 240);
      return `HTTP ${status}: ${codePrefix}${msg}`;
    },
  });
}

function isAlreadyExistsResponse(response: D1HttpResponse): boolean {
  if (response.status === 409) return true;
  return extractErrors(response.text).some((entry) => Option.contains(entry.code, D1_ALREADY_EXISTS_ERROR_CODE));
}

function isRetryableStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 429 || status >= 500;
}

function isResourceStateShape(value: unknown): value is AlchemyState.ResourceState {
  if (!Predicate.isObject(value)) return false;
  const maybeKind = Option.fromUndefinedOr(value["kind"]);
  if (Option.isSome(maybeKind) && maybeKind.value !== "resource") return false;
  return (
    typeof value["resourceType"] === "string" &&
    typeof value["fqn"] === "string" &&
    typeof value["logicalId"] === "string" &&
    typeof value["instanceId"] === "string" &&
    typeof value["providerVersion"] === "number" &&
    typeof value["status"] === "string" &&
    RESOURCE_STATUSES.has(value["status"]) &&
    Array.isArray(value["downstream"]) &&
    Array.isArray(value["bindings"])
  );
}

function isActionStateShape(value: unknown): value is AlchemyState.ActionState {
  if (!Predicate.isObject(value)) return false;
  const status = value["status"];
  return (
    value["kind"] === "action" &&
    typeof value["actionType"] === "string" &&
    typeof value["fqn"] === "string" &&
    typeof value["logicalId"] === "string" &&
    (status === "running" || status === "ran") &&
    Array.isArray(value["downstream"]) &&
    typeof value["inputHash"] === "string"
  );
}

function isPersistedState(value: unknown): value is AlchemyState.PersistedState {
  return isActionStateShape(value) || isResourceStateShape(value);
}

function isReplacedResourceState(value: unknown): value is AlchemyState.ReplacedResourceState {
  return isResourceStateShape(value) && value.status === "replaced";
}

function decodeStatePayload(rawJson: string, label: string): Effect.Effect<unknown, AlchemyState.StateStoreError> {
  const parsed = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(rawJson);
  const revived = Effect.map(parsed, (value) => AlchemyState.reviveStateRecursive(value));
  return Effect.mapError(revived, (cause) => stateError(`Cloudflare D1 state store failed to decode ${label}: ${cause.message}`));
}

function encodeStatePayload(value: unknown, label: string): Effect.Effect<Option.Option<string>, AlchemyState.StateStoreError> {
  return Effect.try({
    try: () => {
      const encoded = AlchemyState.encodeState(value);
      const serialized = JSON.stringify(encoded);
      return typeof serialized === "string" ? Option.some(serialized) : Option.none();
    },
    catch: (cause) => stateError(`Cloudflare D1 state store failed to encode ${label}: ${cause instanceof Error ? cause.message : String(cause)}`),
  });
}

function readRowString(row: Readonly<Record<string, unknown>>, column: string): Option.Option<string> {
  const value = row[column];
  return typeof value === "string" ? Option.some(value) : Option.none();
}

/**
 * Builds an Alchemy `StateService` backed by a Cloudflare D1 database using Cloudflare's D1 REST API (`D1 Write`).
 *
 * Designed for ephemeral CI runners using short-lived Jive OIDC deploy tokens (`Workers Scripts Write` + `D1 Write`),
 * avoiding Cloudflare Secrets Store dependencies and automatically retrying transient D1 token propagation `HTTP 403`
 * responses until the token becomes active.
 */
export function makeCloudflareD1StateService(
  options: CloudflareD1StateOptions = DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS,
): Effect.Effect<AlchemyState.StateService> {
  return Effect.gen(function* () {
    const resolveConfig = (): Effect.Effect<ResolvedD1StateConfig, AlchemyState.StateStoreError> =>
      Effect.gen(function* () {
        const env = Option.getOrElse(options.maybeEnvironment, () => currentEnvironment());
        const maybeAccountId = Option.orElse(nonEmpty(options.maybeAccountId), () => nonEmptyEnv(env, CLOUDFLARE_ACCOUNT_ID_ENV));
        const maybeApiToken = Option.orElse(nonEmpty(options.maybeApiToken), () => nonEmptyEnv(env, CLOUDFLARE_API_TOKEN_ENV));
        if (Option.isNone(maybeAccountId) || !ACCOUNT_ID_PATTERN.test(maybeAccountId.value)) {
          return yield* Effect.fail(stateError(`Cloudflare D1 state store requires a valid 32-hex-character ${CLOUDFLARE_ACCOUNT_ID_ENV}.`));
        }
        if (Option.isNone(maybeApiToken)) {
          return yield* Effect.fail(stateError(`Cloudflare D1 state store requires ${CLOUDFLARE_API_TOKEN_ENV}.`));
        }

        const maybeConfiguredName = Option.orElse(nonEmpty(options.maybeDatabaseName), () => nonEmptyEnv(env, JIVE_ALCHEMY_STATE_D1_NAME_ENV));
        const databaseName = Option.getOrElse(maybeConfiguredName, () => DEFAULT_D1_STATE_DATABASE_NAME);
        if (!D1_DATABASE_NAME_PATTERN.test(databaseName)) {
          const msg = `Invalid Cloudflare D1 state database name "${databaseName}": expected 1-63 alphanumeric, hyphen, or underscore characters.`;
          return yield* Effect.fail(stateError(msg));
        }

        const maybeDatabaseId = Option.orElse(nonEmpty(options.maybeDatabaseId), () => nonEmptyEnv(env, JIVE_ALCHEMY_STATE_D1_ID_ENV));
        if (Option.isSome(maybeDatabaseId) && !D1_DATABASE_ID_PATTERN.test(maybeDatabaseId.value)) {
          const msg = `Invalid Cloudflare D1 state database ID "${maybeDatabaseId.value}": expected alphanumeric characters and hyphens only.`;
          return yield* Effect.fail(stateError(msg));
        }

        return { accountId: maybeAccountId.value, apiToken: maybeApiToken.value, databaseName, maybeDatabaseId };
      });

    const apiBase = options.apiBaseUrl.replace(/\/+$/, "");

    const sendD1Request = (input: {
      readonly apiToken: string;
      readonly method: "GET" | "POST";
      readonly path: string;
      readonly maybeBody: Option.Option<Readonly<Record<string, unknown>>>;
      readonly doing: string;
    }): Effect.Effect<D1HttpResponse, AlchemyState.StateStoreError> =>
      Effect.gen(function* () {
        const url = `${apiBase}${input.path}`;
        const deadline = options.now() + options.retryTimeoutMs;

        for (;;) {
          const attempt = yield* Effect.tryPromise({
            try: async (): Promise<D1HttpResponse> => {
              const headers = {
                Authorization: `Bearer ${input.apiToken}`,
                "Content-Type": "application/json",
              };
              const baseInit: RequestInit = {
                method: input.method,
                redirect: "error",
                signal: AbortSignal.timeout(30_000),
                headers,
              };
              const init: RequestInit = Option.match(input.maybeBody, {
                onNone: () => baseInit,
                onSome: (body) => ({ ...baseInit, body: JSON.stringify(body) }),
              });
              const response = await options.fetchFn(url, init);
              const text = await response.text();
              return { status: response.status, text };
            },
            catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
          }).pipe(Effect.result);

          if (attempt._tag === "Success") {
            const response = attempt.success;
            if (!isRetryableStatus(response.status)) {
              return response;
            }
            if (options.now() >= deadline || options.now() + options.retryIntervalMs > deadline) {
              const detail = formatD1ErrorDetail(response.text, response.status);
              const msg = `Cloudflare D1 state store failed while ${input.doing} (${detail}).`;
              return yield* Effect.fail(stateError(msg, Option.some(response.status)));
            }
          } else if (options.now() >= deadline || options.now() + options.retryIntervalMs > deadline) {
            return yield* Effect.fail(stateError(`Cloudflare D1 state store network error while ${input.doing}: ${attempt.failure}`));
          }

          yield* Effect.promise(() => options.sleep(options.retryIntervalMs));
        }
      });

    const findDatabaseByName = (input: {
      readonly accountId: string;
      readonly apiToken: string;
      readonly databaseName: string;
    }): Effect.Effect<Option.Option<string>, AlchemyState.StateStoreError> =>
      Effect.gen(function* () {
        for (let page = 1; page <= MAX_D1_LIST_PAGES; page += 1) {
          const query = new URLSearchParams({ name: input.databaseName, per_page: "100", page: String(page) });
          const response = yield* sendD1Request({
            apiToken: input.apiToken,
            method: "GET",
            path: `/accounts/${encodeURIComponent(input.accountId)}/d1/database?${query.toString()}`,
            maybeBody: Option.none(),
            doing: `looking up D1 state database "${input.databaseName}"`,
          });
          if (response.status < 200 || response.status >= 300) {
            const detail = formatD1ErrorDetail(response.text, response.status);
            const msg = `Cloudflare D1 state store could not list databases (${detail}).`;
            return yield* Effect.fail(stateError(msg, Option.some(response.status)));
          }
          const rawDecoded = Schema.decodeUnknownEffect(Schema.fromJsonString(D1ListResponseSchema))(response.text);
          const maybeStatus = Option.some(response.status);
          const decoded = yield* Effect.mapError(rawDecoded, (cause) => {
            const msg = `Unexpected Cloudflare D1 list response shape: ${cause.message}`;
            return stateError(msg, maybeStatus);
          });
          if (!decoded.success) {
            const detail = formatD1ErrorDetail(response.text, response.status);
            const msg = `Cloudflare D1 state store list call returned success=false (${detail}).`;
            return yield* Effect.fail(stateError(msg, Option.some(response.status)));
          }
          const databases = Option.getOrElse(Option.flatten(decoded.result), () => []);
          const maybeExact = Arr.findFirst(databases, (db) => db.name === input.databaseName);
          if (Option.isSome(maybeExact)) {
            return Option.some(maybeExact.value.uuid);
          }
          const maybeTotalPages = Option.flatMap(Option.flatten(decoded.result_info), (info) => info.total_pages);
          const totalPages = Option.getOrElse(maybeTotalPages, () => 1);
          if (page >= totalPages) {
            return Option.none();
          }
        }
        return Option.none();
      });

    const executeQuery = (input: {
      readonly accountId: string;
      readonly apiToken: string;
      readonly databaseId: string;
      readonly sql: string;
      readonly params: ReadonlyArray<D1SqlParam>;
      readonly doing: string;
    }): Effect.Effect<D1Rows, AlchemyState.StateStoreError> =>
      Effect.gen(function* () {
        const body: Readonly<Record<string, unknown>> = input.params.length > 0 ? { sql: input.sql, params: input.params } : { sql: input.sql };
        const response = yield* sendD1Request({
          apiToken: input.apiToken,
          method: "POST",
          path: `/accounts/${encodeURIComponent(input.accountId)}/d1/database/${encodeURIComponent(input.databaseId)}/query`,
          maybeBody: Option.some(body),
          doing: input.doing,
        });
        if (response.status < 200 || response.status >= 300) {
          const detail = formatD1ErrorDetail(response.text, response.status);
          const msg = `Cloudflare D1 state store query failed while ${input.doing} (${detail}).`;
          return yield* Effect.fail(stateError(msg, Option.some(response.status)));
        }
        const rawDecoded = Schema.decodeUnknownEffect(Schema.fromJsonString(D1QueryResponseSchema))(response.text);
        const maybeStatus = Option.some(response.status);
        const decoded = yield* Effect.mapError(rawDecoded, (cause) => {
          const msg = `Unexpected Cloudflare D1 query response shape: ${cause.message}`;
          return stateError(msg, maybeStatus);
        });
        if (!decoded.success) {
          const detail = formatD1ErrorDetail(response.text, response.status);
          const msg = `Cloudflare D1 state store query returned success=false while ${input.doing} (${detail}).`;
          return yield* Effect.fail(stateError(msg, Option.some(response.status)));
        }
        const statements = Option.getOrElse(Option.flatten(decoded.result), () => []);
        const maybeFirst = Arr.head(statements);
        if (Option.isNone(maybeFirst)) {
          return [];
        }
        if (Option.contains(maybeFirst.value.success, false)) {
          const msg = `Cloudflare D1 state store statement failed while ${input.doing}.`;
          return yield* Effect.fail(stateError(msg, Option.some(response.status)));
        }
        return Option.getOrElse(Option.flatten(maybeFirst.value.results), () => []);
      });

    const initialize = Effect.gen(function* () {
      const config = yield* resolveConfig();
      const dbLookup = { accountId: config.accountId, apiToken: config.apiToken, databaseName: config.databaseName };
      let databaseId: string;

      if (Option.isSome(config.maybeDatabaseId)) {
        databaseId = config.maybeDatabaseId.value;
      } else {
        const maybeExisting = yield* findDatabaseByName(dbLookup);
        if (Option.isSome(maybeExisting)) {
          databaseId = maybeExisting.value;
        } else {
          const createResponse = yield* sendD1Request({
            apiToken: config.apiToken,
            method: "POST",
            path: `/accounts/${encodeURIComponent(config.accountId)}/d1/database`,
            maybeBody: Option.some({ name: config.databaseName }),
            doing: `creating D1 state database "${config.databaseName}"`,
          });
          if (isAlreadyExistsResponse(createResponse)) {
            const maybeRaced = yield* findDatabaseByName(dbLookup);
            if (Option.isNone(maybeRaced)) {
              const msg = `Cloudflare D1 reported state database "${config.databaseName}" already exists, but it could not be found.`;
              return yield* Effect.fail(stateError(msg, Option.some(createResponse.status)));
            }
            databaseId = maybeRaced.value;
          } else if (createResponse.status < 200 || createResponse.status >= 300) {
            const detail = formatD1ErrorDetail(createResponse.text, createResponse.status);
            const msg = `Cloudflare D1 state store could not create database "${config.databaseName}" (${detail}).`;
            return yield* Effect.fail(stateError(msg, Option.some(createResponse.status)));
          } else {
            const rawDecoded = Schema.decodeUnknownEffect(Schema.fromJsonString(D1CreateResponseSchema))(createResponse.text);
            const maybeStatus = Option.some(createResponse.status);
            const decoded = yield* Effect.mapError(rawDecoded, (cause) => {
              const msg = `Unexpected Cloudflare D1 create response shape: ${cause.message}`;
              return stateError(msg, maybeStatus);
            });
            const maybeCreated = Option.flatten(decoded.result);
            if (!decoded.success || Option.isNone(maybeCreated)) {
              const detail = formatD1ErrorDetail(createResponse.text, createResponse.status);
              const msg = `Cloudflare D1 state store could not create database "${config.databaseName}" (${detail}).`;
              return yield* Effect.fail(stateError(msg, Option.some(createResponse.status)));
            }
            databaseId = maybeCreated.value.uuid;
          }
        }
      }

      yield* executeQuery({
        accountId: config.accountId,
        apiToken: config.apiToken,
        databaseId,
        sql: CREATE_RESOURCE_STATE_TABLE_SQL,
        params: [],
        doing: "creating alchemy_resource_state table",
      });
      yield* executeQuery({
        accountId: config.accountId,
        apiToken: config.apiToken,
        databaseId,
        sql: CREATE_STACK_OUTPUT_TABLE_SQL,
        params: [],
        doing: "creating alchemy_stack_output table",
      });

      return { accountId: config.accountId, apiToken: config.apiToken, databaseId };
    });

    const ready = yield* Effect.cached(initialize);

    const query = (sql: string, params: ReadonlyArray<D1SqlParam>, doing: string): Effect.Effect<D1Rows, AlchemyState.StateStoreError> =>
      Effect.gen(function* () {
        const connection = yield* ready;
        return yield* executeQuery({ ...connection, sql, params, doing });
      });

    const getMaybe = (request: ResourceKey): Effect.Effect<Option.Option<AlchemyState.PersistedState>, AlchemyState.StateStoreError> =>
      Effect.gen(function* () {
        const rows = yield* query(SELECT_RESOURCE_SQL, [request.stack, request.stage, request.fqn], `reading resource "${request.fqn}"`);
        const maybeData = Option.flatMap(Arr.head(rows), (row) => readRowString(row, "data"));
        if (Option.isNone(maybeData)) {
          return Option.none<AlchemyState.PersistedState>();
        }
        const decoded = yield* decodeStatePayload(maybeData.value, `resource "${request.fqn}"`);
        if (!isPersistedState(decoded)) {
          return yield* Effect.fail(stateError(`Cloudflare D1 state store row for "${request.fqn}" is not a valid persisted Alchemy state.`));
        }
        return Option.some(decoded);
      });

    const getOutputMaybe = (request: StackStageKey): Effect.Effect<Option.Option<unknown>, AlchemyState.StateStoreError> =>
      Effect.gen(function* () {
        const scope = `${request.stack}/${request.stage}`;
        const rows = yield* query(SELECT_STACK_OUTPUT_SQL, [request.stack, request.stage], `reading stack output for "${scope}"`);
        const maybeData = Option.flatMap(Arr.head(rows), (row) => readRowString(row, "data"));
        if (Option.isNone(maybeData)) {
          return Option.none<unknown>();
        }
        return Option.some(yield* decodeStatePayload(maybeData.value, `stack output "${scope}"`));
      });

    const service: AlchemyState.StateService = {
      id: "cloudflare-d1",
      getVersion: () => Effect.succeed(AlchemyState.STATE_STORE_VERSION),
      listStacks: () =>
        Effect.gen(function* () {
          const rows = yield* query(LIST_STACKS_SQL, [], "listing stacks");
          return Arr.getSomes(rows.map((row) => readRowString(row, "stack")));
        }),
      listStages: (stack: string) =>
        Effect.gen(function* () {
          const rows = yield* query(LIST_STAGES_SQL, [stack, stack], `listing stages for stack "${stack}"`);
          return Arr.getSomes(rows.map((row) => readRowString(row, "stage")));
        }),
      get: (request) => Effect.map(getMaybe(request), Option.getOrUndefined),
      getReplacedResources: (request) =>
        Effect.gen(function* () {
          const scope = `${request.stack}/${request.stage}`;
          const rows = yield* query(SELECT_REPLACED_SQL, [request.stack, request.stage], `listing replaced resources for "${scope}"`);
          const replaced: Array<AlchemyState.ReplacedResourceState> = [];
          for (const row of rows) {
            const maybeData = readRowString(row, "data");
            if (Option.isNone(maybeData)) continue;
            const decoded = yield* decodeStatePayload(maybeData.value, "replaced resource state");
            if (!isReplacedResourceState(decoded)) {
              return yield* Effect.fail(stateError("Cloudflare D1 state store returned a malformed replaced resource state row."));
            }
            replaced.push(decoded);
          }
          return replaced;
        }),
      set: (request) =>
        Effect.gen(function* () {
          const maybeSerialized = yield* encodeStatePayload(request.value, `resource "${request.fqn}"`);
          if (Option.isNone(maybeSerialized)) {
            return yield* Effect.fail(stateError(`Cloudflare D1 state store could not serialize resource "${request.fqn}".`));
          }
          const params: ReadonlyArray<D1SqlParam> = [request.stack, request.stage, request.fqn, request.value.status, maybeSerialized.value, options.now()];
          yield* query(UPSERT_RESOURCE_STATE_SQL, params, `writing resource "${request.fqn}"`);
          return request.value;
        }),
      delete: (request) =>
        Effect.gen(function* () {
          yield* query(DELETE_RESOURCE_SQL, [request.stack, request.stage, request.fqn], `deleting resource "${request.fqn}"`);
        }),
      deleteStack: (request) =>
        Effect.gen(function* () {
          const maybeStage = Option.fromUndefinedOr(request.stage);
          if (Option.isNone(maybeStage)) {
            yield* query(DELETE_STACK_RESOURCES_SQL, [request.stack], `deleting resources for stack "${request.stack}"`);
            yield* query(DELETE_STACK_OUTPUTS_SQL, [request.stack], `deleting outputs for stack "${request.stack}"`);
          } else {
            const scope = `${request.stack}/${maybeStage.value}`;
            yield* query(DELETE_STAGE_RESOURCES_SQL, [request.stack, maybeStage.value], `deleting resources for "${scope}"`);
            yield* query(DELETE_STAGE_OUTPUT_SQL, [request.stack, maybeStage.value], `deleting output for "${scope}"`);
          }
        }),
      list: (request) =>
        Effect.gen(function* () {
          const scope = `${request.stack}/${request.stage}`;
          const rows = yield* query(LIST_RESOURCES_SQL, [request.stack, request.stage], `listing resources for "${scope}"`);
          return Arr.getSomes(rows.map((row) => readRowString(row, "fqn")));
        }),
      getOutput: (request) => Effect.map(getOutputMaybe(request), Option.getOrUndefined),
      setOutput: (request) =>
        Effect.gen(function* () {
          const scope = `${request.stack}/${request.stage}`;
          const maybeSerialized = yield* encodeStatePayload(request.value, `stack output "${scope}"`);
          if (Option.isNone(maybeSerialized)) {
            yield* query(DELETE_STAGE_OUTPUT_SQL, [request.stack, request.stage], `clearing stack output for "${scope}"`);
            return request.value;
          }
          const params: ReadonlyArray<D1SqlParam> = [request.stack, request.stage, maybeSerialized.value, options.now()];
          yield* query(UPSERT_STACK_OUTPUT_SQL, params, `writing stack output for "${scope}"`);
          return request.value;
        }),
    };

    return service;
  });
}

/**
 * Alchemy `State` layer backed by a Cloudflare D1 database via the D1 REST API (`D1 Write`).
 * Idempotently creates the `jive-alchemy-state` database and tables on first use, requiring zero Cloudflare Secrets Store scopes.
 */
export function cloudflareD1State(options: CloudflareD1StateOptions = DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS): Layer.Layer<AlchemyState.State> {
  return Layer.effect(AlchemyState.State, Effect.cached(makeCloudflareD1StateService(options)));
}
