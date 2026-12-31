import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as AlchemyState from "alchemy/State";
import { Duration, Effect, Option, Redacted, Schema } from "effect";
import { CLOUDFLARE_ACCOUNT_ID_ENV, CLOUDFLARE_API_TOKEN_ENV, type HttpFetch } from "./credentials";
import {
  DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS,
  DEFAULT_D1_STATE_DATABASE_NAME,
  JIVE_ALCHEMY_STATE_D1_ID_ENV,
  JIVE_ALCHEMY_STATE_D1_NAME_ENV,
  cloudflareD1State,
  makeCloudflareD1StateService,
} from "./d1-state";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const API_TOKEN = "cf-secret-deploy-token-do-not-leak";

const NO_NAMESPACE = Schema.encodeSync(Schema.Struct({ namespace: Schema.OptionFromUndefinedOr(Schema.Never) }))({ namespace: Option.none() });
const NO_VALUE = Schema.encodeSync(Schema.Struct({ value: Schema.OptionFromUndefinedOr(Schema.Never) }))({ value: Option.none() });

const CreateBodySchema = Schema.Struct({
  name: Schema.NonEmptyString,
});

const QueryBodySchema = Schema.Struct({
  sql: Schema.NonEmptyString,
  params: Schema.OptionFromOptionalKey(Schema.Array(Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]))),
});

interface FakeD1Harness {
  readonly fetchFn: HttpFetch;
  readonly databases: Map<string, { readonly uuid: string; readonly name: string; readonly sqlite: Database }>;
  readonly calls: Array<{ readonly method: string; readonly path: string }>;
  readonly close: () => void;
  failNextWithStatuses: Array<number>;
  conflictOnNextCreate: boolean;
  onBeforeCreate: (name: string) => void;
}

function readInitBodyString(init: RequestInit): string {
  const maybeBody = Option.filter(Option.fromNullishOr(init.body), (body): body is string => typeof body === "string");
  return Option.getOrElse(maybeBody, () => "");
}

function createFakeD1Harness(): FakeD1Harness {
  const databases = new Map<string, { readonly uuid: string; readonly name: string; readonly sqlite: Database }>();
  const calls: Array<{ readonly method: string; readonly path: string }> = [];
  let seq = 1;

  const harness: FakeD1Harness = {
    databases,
    calls,
    failNextWithStatuses: [],
    conflictOnNextCreate: false,
    onBeforeCreate: () => {},
    close: () => {
      for (const entry of databases.values()) {
        entry.sqlite.close();
      }
    },
    fetchFn: async (input, init) => {
      const url = typeof input === "string" ? new URL(input) : input;
      const method = Option.getOrElse(Option.fromUndefinedOr(init.method), () => "GET").toUpperCase();
      calls.push({ method, path: `${url.pathname}${url.search}` });

      const headers = new Headers(Option.getOrElse(Option.fromUndefinedOr(init.headers), () => ({})));
      if (!Option.contains(Option.fromNullOr(headers.get("authorization")), `Bearer ${API_TOKEN}`)) {
        return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 });
      }

      const maybeNextFail = Option.fromUndefinedOr(harness.failNextWithStatuses.shift());
      if (Option.isSome(maybeNextFail)) {
        const nextFail = maybeNextFail.value;
        return Response.json(
          { success: false, errors: [{ code: nextFail === 401 || nextFail === 403 ? 10000 : 9999, message: `Injected HTTP ${nextFail}` }] },
          { status: nextFail },
        );
      }

      const listPath = `/client/v4/accounts/${ACCOUNT_ID}/d1/database`;
      if (method === "GET" && url.pathname === listPath) {
        const filterName = Option.getOrElse(Option.fromNullOr(url.searchParams.get("name")), () => "");
        const matching = Array.from(databases.values())
          .filter((entry) => filterName === "" || entry.name.includes(filterName))
          .map((entry) => ({ uuid: entry.uuid, name: entry.name }));
        return Response.json({
          success: true,
          errors: [],
          result: matching,
          result_info: { page: 1, total_pages: 1 },
        });
      }

      if (method === "POST" && url.pathname === listPath) {
        const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(CreateBodySchema))(readInitBodyString(init));
        harness.onBeforeCreate(parsed.name);
        const alreadyExists = Array.from(databases.values()).some((entry) => entry.name === parsed.name);
        if (alreadyExists || harness.conflictOnNextCreate) {
          harness.conflictOnNextCreate = false;
          return Response.json({ success: false, errors: [{ code: 7406, message: "A database with this name already exists" }] }, { status: 409 });
        }
        const uuid = `11111111-2222-4333-8444-${String(seq).padStart(12, "0")}`;
        seq += 1;
        databases.set(uuid, { uuid, name: parsed.name, sqlite: new Database(":memory:") });
        return Response.json({
          success: true,
          errors: [],
          result: { uuid, name: parsed.name },
        });
      }

      const queryPattern = new RegExp(`^/client/v4/accounts/${ACCOUNT_ID}/d1/database/([a-z0-9-]+)/query$`, "i");
      const maybeQueryMatch = Option.fromNullOr(queryPattern.exec(url.pathname));
      if (method === "POST" && Option.isSome(maybeQueryMatch)) {
        const uuid = Option.getOrElse(Option.fromUndefinedOr(maybeQueryMatch.value[1]), () => "");
        const maybeEntry = Option.fromUndefinedOr(databases.get(uuid));
        if (Option.isNone(maybeEntry)) {
          return Response.json({ success: false, errors: [{ code: 7404, message: "Database not found" }] }, { status: 404 });
        }
        const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(QueryBodySchema))(readInitBodyString(init));
        const params = Option.getOrElse(parsed.params, () => []);
        const stmt = maybeEntry.value.sqlite.query(parsed.sql);
        let rows: ReadonlyArray<unknown> = [];
        if (/^\s*select\b/i.test(parsed.sql)) {
          rows = stmt.all(...params);
        } else {
          stmt.run(...params);
        }
        return Response.json({
          success: true,
          errors: [],
          result: [{ success: true, results: rows }],
        });
      }

      return Response.json({ success: false, errors: [{ code: 404, message: "Not found" }] }, { status: 404 });
    },
  };

  return harness;
}

function makeCreatedResource(fqn: string, extraProps: Readonly<Record<string, unknown>> = {}): AlchemyState.ResourceState {
  return {
    kind: "resource",
    resourceType: "Cloudflare.Worker",
    ...NO_NAMESPACE,
    fqn,
    logicalId: fqn,
    instanceId: `inst-${fqn}`,
    providerVersion: 1,
    status: "created",
    downstream: [],
    bindings: [],
    props: { name: fqn, ...extraProps },
    attr: { workerName: fqn },
  };
}

describe("Cloudflare D1 Alchemy state store", () => {
  test("creates the D1 state database & tables idempotently and supports full StateService CRUD + special value round-trips", async () => {
    const harness = createFakeD1Harness();
    let nowMs = 1_700_000_000_000;
    try {
      const service = await Effect.runPromise(
        makeCloudflareD1StateService({
          ...DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS,
          maybeEnvironment: Option.some({
            [CLOUDFLARE_ACCOUNT_ID_ENV]: ACCOUNT_ID,
            [CLOUDFLARE_API_TOKEN_ENV]: API_TOKEN,
          }),
          fetchFn: harness.fetchFn,
          sleep: async () => {},
          now: () => {
            nowMs += 10;
            return nowMs;
          },
        }),
      );

      expect(await Effect.runPromise(service.getVersion())).toBe(AlchemyState.STATE_STORE_VERSION);
      expect(await Effect.runPromise(service.listStacks())).toEqual([]);
      expect(Array.from(harness.databases.values()).map((db) => db.name)).toEqual([DEFAULT_D1_STATE_DATABASE_NAME]);

      const secretDate = new Date("2026-12-31T12:00:00.000Z");
      const rawBytes = new Uint8Array([1, 2, 3, 42]);
      const workerState = makeCreatedResource("JiveEdge", {
        token: Redacted.make("top-secret-value"),
        timeout: Duration.seconds(30),
        deployedAt: secretDate,
        digest: rawBytes,
      });

      const replacedState: AlchemyState.ReplacedResourceState = {
        kind: "resource",
        resourceType: "Cloudflare.D1Database",
        ...NO_NAMESPACE,
        fqn: "EdgeDb",
        logicalId: "EdgeDb",
        instanceId: "inst-EdgeDb-new",
        providerVersion: 1,
        status: "replaced",
        downstream: ["JiveEdge"],
        bindings: [],
        props: { name: "jive-edge-db" },
        attr: { databaseId: "db-2" },
        old: makeCreatedResource("EdgeDb"),
        deleteFirst: false,
      };

      await Effect.runPromise(service.set({ stack: "jive-edge", stage: "prod", fqn: "JiveEdge", value: workerState }));
      await Effect.runPromise(service.set({ stack: "jive-edge", stage: "prod", fqn: "EdgeDb", value: replacedState }));
      await Effect.runPromise(service.setOutput({ stack: "jive-edge", stage: "prod", value: { dbId: "db-2", secret: Redacted.make("out-secret") } }));
      await Effect.runPromise(service.set({ stack: "jive-edge", stage: "staging", fqn: "JiveEdge", value: makeCreatedResource("JiveEdge") }));

      expect(await Effect.runPromise(service.listStacks())).toEqual(["jive-edge"]);
      expect(await Effect.runPromise(service.listStages("jive-edge"))).toEqual(["prod", "staging"]);
      expect(await Effect.runPromise(service.list({ stack: "jive-edge", stage: "prod" }))).toEqual(["EdgeDb", "JiveEdge"]);

      const maybeLoaded = Option.fromUndefinedOr(await Effect.runPromise(service.get({ stack: "jive-edge", stage: "prod", fqn: "JiveEdge" })));
      expect(Option.isSome(maybeLoaded)).toBe(true);
      if (Option.isSome(maybeLoaded) && maybeLoaded.value.status === "created") {
        const tokenProp: unknown = maybeLoaded.value.props["token"];
        const timeoutProp: unknown = maybeLoaded.value.props["timeout"];
        const dateProp: unknown = maybeLoaded.value.props["deployedAt"];
        const bytesProp: unknown = maybeLoaded.value.props["digest"];
        expect(Redacted.isRedacted(tokenProp)).toBe(true);
        if (Redacted.isRedacted(tokenProp)) {
          expect(Redacted.value(tokenProp)).toBe("top-secret-value");
        }
        expect(Duration.isDuration(timeoutProp)).toBe(true);
        if (Duration.isDuration(timeoutProp)) {
          expect(Duration.toSeconds(timeoutProp)).toBe(30);
        }
        expect(dateProp).toBeInstanceOf(Date);
        if (dateProp instanceof Date) {
          expect(dateProp.toISOString()).toBe("2026-12-31T12:00:00.000Z");
        }
        expect(bytesProp).toEqual(rawBytes);
      }

      const replaced = await Effect.runPromise(service.getReplacedResources({ stack: "jive-edge", stage: "prod" }));
      expect(replaced).toHaveLength(1);
      expect(Option.map(Option.fromUndefinedOr(replaced[0]), (item) => item.fqn)).toEqual(Option.some("EdgeDb"));

      const output = await Effect.runPromise(service.getOutput({ stack: "jive-edge", stage: "prod" }));
      expect(output).toEqual({ dbId: "db-2", secret: Redacted.make("out-secret") });

      // Delete one resource and verify removal.
      await Effect.runPromise(service.delete({ stack: "jive-edge", stage: "prod", fqn: "EdgeDb" }));
      const maybeDeleted = Option.fromUndefinedOr(await Effect.runPromise(service.get({ stack: "jive-edge", stage: "prod", fqn: "EdgeDb" })));
      expect(maybeDeleted).toEqual(Option.none());
      expect(await Effect.runPromise(service.list({ stack: "jive-edge", stage: "prod" }))).toEqual(["JiveEdge"]);

      // Clearing stack output with undefined removes the row.
      await Effect.runPromise(service.setOutput({ stack: "jive-edge", stage: "prod", ...NO_VALUE }));
      const maybeClearedOutput = Option.fromUndefinedOr(await Effect.runPromise(service.getOutput({ stack: "jive-edge", stage: "prod" })));
      expect(maybeClearedOutput).toEqual(Option.none());

      // Deleting one stage leaves other stages intact; deleting the whole stack removes all stages.
      await Effect.runPromise(service.deleteStack({ stack: "jive-edge", stage: "prod" }));
      expect(await Effect.runPromise(service.listStages("jive-edge"))).toEqual(["staging"]);
      await Effect.runPromise(service.deleteStack({ stack: "jive-edge" }));
      expect(await Effect.runPromise(service.listStacks())).toEqual([]);

      // Database creation happened only once across all operations.
      const createCalls = harness.calls.filter((call) => call.method === "POST" && call.path === `/client/v4/accounts/${ACCOUNT_ID}/d1/database`);
      expect(createCalls).toHaveLength(1);
    } finally {
      harness.close();
    }
  });

  test("retries transient HTTP 401/403 OIDC propagation and 503 responses and recovers from concurrent 409 database creation", async () => {
    const harness = createFakeD1Harness();
    let nowMs = 1_700_000_000_000;
    let sleepCount = 0;
    try {
      // Simulate fresh Jive OIDC token propagation delay (401 + 403) and transient 503 before D1 accepts it.
      harness.failNextWithStatuses = [401, 403, 503];
      // Simulate a concurrent CI run creating the database right before our POST lands.
      harness.onBeforeCreate = (name) => {
        const racedUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
        harness.databases.set(racedUuid, { uuid: racedUuid, name, sqlite: new Database(":memory:") });
      };

      const layer = cloudflareD1State({
        ...DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS,
        maybeEnvironment: Option.some({
          [CLOUDFLARE_ACCOUNT_ID_ENV]: ACCOUNT_ID,
          [CLOUDFLARE_API_TOKEN_ENV]: API_TOKEN,
          [JIVE_ALCHEMY_STATE_D1_NAME_ENV]: "custom-alchemy-state",
        }),
        retryTimeoutMs: 20_000,
        retryIntervalMs: 1_000,
        fetchFn: harness.fetchFn,
        sleep: async (ms) => {
          sleepCount += 1;
          nowMs += ms;
        },
        now: () => nowMs,
      });

      const stacks = await Effect.runPromise(
        Effect.gen(function* () {
          const stateEffect = yield* AlchemyState.State;
          const state = yield* stateEffect;
          yield* state.set({ stack: "demo", stage: "prod", fqn: "Api", value: makeCreatedResource("Api") });
          return yield* state.listStacks();
        }).pipe(Effect.provide(layer)),
      );

      expect(stacks).toEqual(["demo"]);
      expect(sleepCount).toBe(3);
      expect(Array.from(harness.databases.keys())).toEqual(["aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"]);
    } finally {
      harness.close();
    }
  });

  test("uses pinned JIVE_ALCHEMY_STATE_D1_ID without listing or creating databases and never leaks API tokens on failure", async () => {
    const harness = createFakeD1Harness();
    const pinnedUuid = "22222222-3333-4444-8555-666666666666";
    harness.databases.set(pinnedUuid, { uuid: pinnedUuid, name: "existing-state", sqlite: new Database(":memory:") });
    try {
      const service = await Effect.runPromise(
        makeCloudflareD1StateService({
          ...DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS,
          maybeEnvironment: Option.some({
            [CLOUDFLARE_ACCOUNT_ID_ENV]: ACCOUNT_ID,
            [CLOUDFLARE_API_TOKEN_ENV]: API_TOKEN,
            [JIVE_ALCHEMY_STATE_D1_ID_ENV]: pinnedUuid,
          }),
          fetchFn: harness.fetchFn,
          sleep: async () => {},
          now: () => 1_700_000_000_000,
        }),
      );

      expect(await Effect.runPromise(service.listStacks())).toEqual([]);
      expect(harness.calls.some((call) => call.path.includes("/d1/database?"))).toBe(false);
      expect(harness.calls.some((call) => call.method === "POST" && call.path.endsWith("/d1/database"))).toBe(false);

      // Missing credentials produce a clean StateStoreError without leaking secrets.
      const unconfigured = await Effect.runPromise(
        makeCloudflareD1StateService({
          ...DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS,
          maybeEnvironment: Option.some({}),
          fetchFn: harness.fetchFn,
        }),
      );
      const result = await Effect.runPromise(Effect.result(unconfigured.listStacks()));
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("StateStoreError");
        expect(result.failure.message).toContain(CLOUDFLARE_ACCOUNT_ID_ENV);
        expect(result.failure.message).not.toContain(API_TOKEN);
      }
    } finally {
      harness.close();
    }
  });
});
