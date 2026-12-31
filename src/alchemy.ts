import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import type * as AlchemyState from "alchemy/State";
import { type Config, Effect, type Layer, Option, Predicate, Record } from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { pathToFileURL } from "node:url";
import { hasEnvironmentCloudflareCredentials } from "./internal/public/credentials";
import {
  DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS,
  DEFAULT_D1_STATE_DATABASE_NAME,
  JIVE_ALCHEMY_STATE_D1_ID_ENV,
  JIVE_ALCHEMY_STATE_D1_NAME_ENV,
  cloudflareD1State,
  makeCloudflareD1StateService,
  type CloudflareD1StateOptions,
} from "./internal/public/d1-state";
import { JIVE_ALCHEMY_OFFLINE_STATE_ENV } from "./internal/public/manifest";
import {
  CLOUDFLARE_VIRTUAL_MODULE_PREFIX,
  discoverWorkersSync,
  scanWorkerExportsSync,
  workerImportsCloudflareVirtualModuleSync,
  type DiscoveredWorker,
} from "./internal/public/workers";

export {
  DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS,
  DEFAULT_D1_STATE_DATABASE_NAME,
  JIVE_ALCHEMY_OFFLINE_STATE_ENV,
  JIVE_ALCHEMY_STATE_D1_ID_ENV,
  JIVE_ALCHEMY_STATE_D1_NAME_ENV,
  cloudflareD1State,
  makeCloudflareD1StateService,
  type CloudflareD1StateOptions,
};

/** A Cloudflare Worker Effect produced by `Cloudflare.Worker(...)` or `class X extends Cloudflare.Worker<X>()(...) {}`. */
export type CloudflareWorkerEffect = Effect.Effect<Cloudflare.Worker, never, Cloudflare.Providers> & {
  readonly LogicalId: string;
};

/** Services provided by `Cloudflare.providers()`. */
export type CloudflareProvidedServices = Layer.Success<ReturnType<typeof Cloudflare.providers>>;

/** Provider services from `Cloudflare.providers()` accepted by `Alchemy.Stack`. */
export type CloudflareStackProviderServices = Extract<CloudflareProvidedServices, Alchemy.ProviderServices>;

/**
 * How `registerDiscoveredWorkers` registers `src/workers/*.ts` files:
 * - `"auto"` (default): detects `cloudflare:*` virtual module imports (direct or transitive) and registers those
 *   Workers externally without loading them in Bun; otherwise imports the module to support Effect-native
 *   `Cloudflare.Worker` exports and plain `{ fetch }` handlers (with automatic external fallback on `cloudflare:*`
 *   resolution errors).
 * - `"external"`: never dynamically imports Worker files in Bun; registers every discovered Worker directly as
 *   `Cloudflare.Worker(logicalId, { ...workerProps, main: "./src/workers/<name>.ts" })`.
 */
export type WorkerRegistrationMode = "auto" | "external";

/** Options for `createCloudflareStack`. */
export interface CloudflareStackOptions<ROut = CloudflareProvidedServices> {
  readonly maybeProviders: Option.Option<Layer.Layer<ROut, never, Alchemy.StackServices>>;
  readonly maybeState: Option.Option<Layer.Layer<AlchemyState.State, never, Alchemy.StackServices>>;
  readonly maybeStateOptions: Option.Option<Cloudflare.CloudflareStateOptions>;
  readonly maybeSecrets: Option.Option<Alchemy.StackSecrets>;
}

/** Default options for `createCloudflareStack`: uses `Cloudflare.providers()` and `Cloudflare.state()`. */
export const DEFAULT_CLOUDFLARE_STACK_OPTIONS: CloudflareStackOptions = {
  maybeProviders: Option.none(),
  maybeState: Option.none(),
  maybeStateOptions: Option.none(),
  maybeSecrets: Option.none(),
};

/** Options for `registerDiscoveredWorkers`. */
export interface RegisterDiscoveredWorkersOptions {
  readonly maybeRootDir: Option.Option<string>;
  readonly maybeWorkersDir: Option.Option<string>;
  readonly workerProps: Readonly<Record<string, Omit<Cloudflare.WorkerProps, "main">>>;
  readonly mode: WorkerRegistrationMode;
}

/** Default options for `registerDiscoveredWorkers`: scans `src/workers/*.ts` under `process.cwd()` in `"auto"` mode. */
export const DEFAULT_REGISTER_WORKERS_OPTIONS: RegisterDiscoveredWorkersOptions = {
  maybeRootDir: Option.none(),
  maybeWorkersDir: Option.none(),
  workerProps: {},
  mode: "auto",
};

/** Options for `defineCloudflareBackend`. */
export interface CloudflareBackendOptions<ROut = CloudflareProvidedServices> extends CloudflareStackOptions<ROut>, RegisterDiscoveredWorkersOptions {}

/** Default options for `defineCloudflareBackend`. */
export const DEFAULT_CLOUDFLARE_BACKEND_OPTIONS: CloudflareBackendOptions = {
  ...DEFAULT_CLOUDFLARE_STACK_OPTIONS,
  ...DEFAULT_REGISTER_WORKERS_OPTIONS,
};

const CLOUDFLARE_VIRTUAL_SPECIFIER_ERROR_PATTERN = /\bcloudflare:[a-z0-9_-]+/i;

function hasStringLogicalId(value: object): value is { readonly LogicalId: string } {
  return "LogicalId" in value && typeof value.LogicalId === "string" && value.LogicalId.length > 0;
}

/** Runtime type guard for Alchemy Effect-native `Cloudflare.Worker` declarations (both function and class forms). */
export function isCloudflareWorkerEffect(value: unknown): value is CloudflareWorkerEffect {
  return Effect.isEffect(value) && (Predicate.isObject(value) || typeof value === "function") && hasStringLogicalId(value);
}

function isPlainWorkerHandlerModule(value: unknown): boolean {
  if (!Predicate.isObject(value)) return false;
  const handlerNames = ["fetch", "scheduled", "queue", "email", "tail", "tailStream"] as const;
  return handlerNames.some((name) => name in value && typeof value[name] === "function");
}

function readNamespaceEntries(moduleNamespace: unknown): ReadonlyArray<readonly [string, unknown]> {
  if (!Predicate.isObject(moduleNamespace)) return [];
  return Object.entries(moduleNamespace);
}

function readDefaultExport(moduleNamespace: unknown): Option.Option<unknown> {
  if (!Predicate.isObject(moduleNamespace) || !("default" in moduleNamespace)) return Option.none();
  return Option.fromUndefinedOr(moduleNamespace["default"]);
}

function isCloudflareVirtualModuleImportError(cause: unknown): boolean {
  if (Predicate.isObject(cause)) {
    if ("specifier" in cause && typeof cause["specifier"] === "string" && cause["specifier"].startsWith(CLOUDFLARE_VIRTUAL_MODULE_PREFIX)) {
      return true;
    }
    if ("message" in cause && typeof cause["message"] === "string" && CLOUDFLARE_VIRTUAL_SPECIFIER_ERROR_PATTERN.test(cause["message"])) {
      return true;
    }
  }
  return CLOUDFLARE_VIRTUAL_SPECIFIER_ERROR_PATTERN.test(String(cause));
}

/**
 * Resolves the Alchemy state store layer for a Cloudflare backend stack:
 * 1. Explicit `maybeState` override when provided.
 * 2. `Alchemy.inMemoryState()` when `JIVE_ALCHEMY_OFFLINE_STATE=1` (used during credential-free CI build verification).
 * 3. `Cloudflare.state(stateOptions)` when explicit `maybeStateOptions` are provided.
 * 4. `cloudflareD1State(...)` when `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` are set (CI / OIDC deploys using only `D1 Write`, no Secrets Store).
 * 5. `Cloudflare.state()` otherwise (local interactive OAuth profile).
 */
export function resolveBackendStateLayer(
  maybeState: Option.Option<Layer.Layer<AlchemyState.State, never, Alchemy.StackServices>>,
  maybeStateOptions: Option.Option<Cloudflare.CloudflareStateOptions>,
  environment: Readonly<Record<string, string>> = currentEnvironment(),
): Layer.Layer<AlchemyState.State, never, Alchemy.StackServices> {
  if (Option.isSome(maybeState)) {
    return maybeState.value;
  }
  if (Option.contains(Record.get(environment, JIVE_ALCHEMY_OFFLINE_STATE_ENV), "1")) {
    return Alchemy.inMemoryState();
  }
  if (Option.isSome(maybeStateOptions)) {
    return Cloudflare.state(maybeStateOptions.value);
  }
  if (hasEnvironmentCloudflareCredentials(environment)) {
    return cloudflareD1State({
      ...DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS,
      maybeEnvironment: Option.some(environment),
    });
  }
  return Cloudflare.state();
}

/**
 * Thin, composable helper around `Alchemy.Stack` that wires `Cloudflare.providers()` and `Cloudflare.state()`
 * (with automatic offline state support for CI builds) while preserving Alchemy's native Effect types.
 */
export function createCloudflareStack<A, Req extends Alchemy.StackServices | CloudflareStackProviderServices = never>(
  stackName: string,
  effect: Effect.Effect<A, Config.ConfigError, Req>,
  options: CloudflareStackOptions = DEFAULT_CLOUDFLARE_STACK_OPTIONS,
): Alchemy.ConfiguredStack<A, Req> {
  const providers: Layer.Layer<CloudflareProvidedServices, never, Alchemy.StackServices> = Option.getOrElse(options.maybeProviders, () =>
    Cloudflare.providers(),
  );
  const state = resolveBackendStateLayer(options.maybeState, options.maybeStateOptions);
  return Option.match(options.maybeSecrets, {
    onNone: () => Alchemy.Stack(stackName, { providers, state }, effect),
    onSome: (secrets) => Alchemy.Stack(stackName, { providers, state, secrets }, effect),
  });
}

function registerExternalWorker(
  worker: DiscoveredWorker,
  existingResources: Readonly<Record<string, unknown>>,
  workerProps: Readonly<Record<string, Omit<Cloudflare.WorkerProps, "main">>>,
): Effect.Effect<Option.Option<Cloudflare.Worker>, never, Cloudflare.Providers> {
  return Effect.gen(function* () {
    if (Object.hasOwn(existingResources, worker.logicalId)) {
      return Option.none();
    }
    const extraProps = Option.getOrElse(Record.get(workerProps, worker.name), (): Omit<Cloudflare.WorkerProps, "main"> => ({}));
    const registered = yield* Cloudflare.Worker(worker.logicalId, {
      ...extraProps,
      main: `./${worker.relativePath}`,
    });
    return Option.some(registered);
  });
}

function registerCloudflareVirtualModuleWorker(
  worker: DiscoveredWorker,
  existingResources: Readonly<Record<string, unknown>>,
  workerProps: Readonly<Record<string, Omit<Cloudflare.WorkerProps, "main">>>,
): Effect.Effect<Option.Option<Cloudflare.Worker>, never, Cloudflare.Providers> {
  return Effect.gen(function* () {
    if (Object.hasOwn(existingResources, worker.logicalId)) {
      return Option.none();
    }
    const exports = yield* Effect.try({
      try: () => scanWorkerExportsSync(worker.absolutePath),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orDie);
    if (!exports.includes("default")) {
      return yield* Effect.die(
        new Error(
          `Worker entrypoint "${worker.relativePath}" imports a Cloudflare virtual module (${CLOUDFLARE_VIRTUAL_MODULE_PREFIX}*) and must export a default Worker handler.`,
        ),
      );
    }
    return yield* registerExternalWorker(worker, existingResources, workerProps);
  });
}

function registerSingleWorker(
  worker: DiscoveredWorker,
  existingResources: Readonly<Record<string, unknown>>,
  workerProps: Readonly<Record<string, Omit<Cloudflare.WorkerProps, "main">>>,
  mode: WorkerRegistrationMode,
): Effect.Effect<Option.Option<Cloudflare.Worker>, never, Cloudflare.Providers> {
  return Effect.gen(function* () {
    if (mode === "external") {
      return yield* registerExternalWorker(worker, existingResources, workerProps);
    }

    if (workerImportsCloudflareVirtualModuleSync(worker.absolutePath)) {
      return yield* registerCloudflareVirtualModuleWorker(worker, existingResources, workerProps);
    }

    const importResult = yield* Effect.tryPromise({
      try: (): Promise<unknown> => import(pathToFileURL(worker.absolutePath).href),
      catch: (cause) => cause,
    }).pipe(Effect.result);

    if (importResult._tag === "Failure") {
      if (isCloudflareVirtualModuleImportError(importResult.failure)) {
        return yield* registerCloudflareVirtualModuleWorker(worker, existingResources, workerProps);
      }
      return yield* Effect.die(importResult.failure);
    }

    const moduleNamespace = importResult.success;
    const maybeDefault = readDefaultExport(moduleNamespace);

    if (Option.isSome(maybeDefault)) {
      const defaultExport = maybeDefault.value;
      if (isCloudflareWorkerEffect(defaultExport)) {
        if (Object.hasOwn(existingResources, defaultExport.LogicalId)) {
          return Option.none();
        }
        const registered = yield* defaultExport;
        return Option.some(registered);
      }
      if (isPlainWorkerHandlerModule(defaultExport)) {
        return yield* registerExternalWorker(worker, existingResources, workerProps);
      }
    }

    const namedWorkers = readNamespaceEntries(moduleNamespace)
      .filter(([key]) => key !== "default")
      .map(([, value]) => value)
      .filter(isCloudflareWorkerEffect);

    const maybeFirstNamed = Option.fromUndefinedOr(namedWorkers[0]);
    if (Option.isSome(maybeFirstNamed)) {
      let maybeLastRegistered: Option.Option<Cloudflare.Worker> = Option.none();
      for (const namedWorker of namedWorkers) {
        if (!Object.hasOwn(existingResources, namedWorker.LogicalId)) {
          maybeLastRegistered = Option.some(yield* namedWorker);
        }
      }
      return maybeLastRegistered;
    }

    return yield* Effect.die(
      new Error(
        `Worker entrypoint "${worker.relativePath}" does not export an Alchemy Cloudflare.Worker or standard fetch handler. Export a Cloudflare.Worker as \`export default\` or a named export.`,
      ),
    );
  });
}

/**
 * Discovers every `src/workers/*.ts` entrypoint and registers each Worker into the current Alchemy stack.
 * Supports Effect-native `Cloudflare.Worker` default/named exports, standard async `{ fetch }` Workers, and
 * Workers importing `cloudflare:*` virtual modules (e.g. `DurableObject` from `cloudflare:workers`) without
 * forcing Bun to evaluate Cloudflare runtime virtual modules at stack load time.
 * Any Worker whose Alchemy `LogicalId` was already registered in the current stack is skipped.
 */
export function registerDiscoveredWorkers(
  options: RegisterDiscoveredWorkersOptions = DEFAULT_REGISTER_WORKERS_OPTIONS,
): Effect.Effect<Readonly<Record<string, Cloudflare.Worker>>, never, Alchemy.Stack | Cloudflare.Providers> {
  return Effect.gen(function* () {
    const stack = yield* Alchemy.Stack;
    const rootDir = Option.getOrElse(options.maybeRootDir, () => process.cwd());
    const discovered = yield* Effect.try({
      try: () => discoverWorkersSync(rootDir, options.maybeWorkersDir),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.orDie);

    const registered: Record<string, Cloudflare.Worker> = {};
    for (const worker of discovered) {
      const maybeRegistered = yield* registerSingleWorker(worker, stack.resources, options.workerProps, options.mode);
      if (Option.isSome(maybeRegistered)) {
        registered[worker.name] = maybeRegistered.value;
      }
    }
    return registered;
  });
}

/**
 * Zero-boilerplate Cloudflare backend stack helper:
 * wires `Cloudflare.providers()` + `Cloudflare.state()` (with offline CI state support) and automatically
 * discovers and registers every Worker in `src/workers/*.ts`.
 */
export function defineCloudflareBackend(
  stackName: string,
  options: CloudflareBackendOptions = DEFAULT_CLOUDFLARE_BACKEND_OPTIONS,
): Alchemy.ConfiguredStack<{ readonly workers: Readonly<Record<string, Cloudflare.Worker>> }, Alchemy.Stack | Cloudflare.Providers> {
  return createCloudflareStack(
    stackName,
    Effect.gen(function* () {
      const workers = yield* registerDiscoveredWorkers(options);
      return { workers };
    }),
    options,
  );
}
