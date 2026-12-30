import { Effect, FileSystem, Option, pipe } from "effect";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, posix, relative, resolve, sep } from "node:path";
import { DEFAULT_STACK_ENTRYPOINT, DEFAULT_WORKERS_DIR } from "./manifest";

/** Default source directory for Cloudflare Worker entrypoints (`src/workers/*.ts`). */
export const WORKERS_SOURCE_DIR = DEFAULT_WORKERS_DIR;

/** Specifier prefix for Cloudflare Workers runtime virtual modules (e.g. `cloudflare:workers`, `cloudflare:sockets`). */
export const CLOUDFLARE_VIRTUAL_MODULE_PREFIX = "cloudflare:";

/**
 * Valid Worker slug pattern: lowercase letters, digits, and single internal hyphens (`[a-z0-9-]+`),
 * 1-63 characters so it is always a valid Cloudflare DNS label and script segment.
 */
export const WORKER_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_WORKER_SLUG_LENGTH = 63;

const IGNORED_TS_SUFFIXES = [".test.ts", ".spec.ts", ".d.ts"] as const;
const NAMED_ALCHEMY_WORKER_EXPORT_PATTERN = /\bexport\s+(?:const|let|var|class)\s+[A-Za-z_$][\w$]*[\s\S]{0,160}\bCloudflare\.Worker\b/;
const DEFAULT_STACK_EXPORT_PATTERN = /\bexport\s+default\b/;

/** Metadata for a single discovered Worker entrypoint under `src/workers/*.ts`. */
export interface DiscoveredWorker {
  /** Lowercase kebab-case slug derived from the filename (e.g. `"api"` or `"email-worker"`). */
  readonly name: string;
  /** Deterministic PascalCase Alchemy logical ID (e.g. `"Api"` or `"EmailWorker"`). */
  readonly logicalId: string;
  /** POSIX path relative to the package root (e.g. `"src/workers/api.ts"`). */
  readonly relativePath: string;
  /** Absolute path on disk. */
  readonly absolutePath: string;
  /** Filename inside the workers directory (e.g. `"api.ts"`). */
  readonly fileName: string;
}

/** Validated Worker entrypoint including how its module exports a Worker. */
export interface ValidatedWorker extends DiscoveredWorker {
  readonly exportKind: "default" | "named-alchemy-worker";
  readonly exports: ReadonlyArray<string>;
}

/** Validated `alchemy.run.ts` stack entrypoint metadata. */
export interface ValidatedStackEntrypoint {
  readonly relativePath: string;
  readonly absolutePath: string;
}

/** Converts a kebab-case Worker slug (e.g. `"email-worker"`) into a PascalCase Alchemy logical ID (`"EmailWorker"`). */
export function workerSlugToLogicalId(slug: string): string {
  return slug
    .split("-")
    .filter((segment) => segment.length > 0)
    .map((segment) => `${segment.charAt(0).toUpperCase()}${segment.slice(1)}`)
    .join("");
}

/** True when `fileName` is a TypeScript test or declaration file that Worker discovery ignores. */
export function isIgnoredWorkerFile(fileName: string): boolean {
  return IGNORED_TS_SUFFIXES.some((suffix) => fileName.endsWith(suffix));
}

/** Validates a Worker slug against lowercase kebab-case rules and Cloudflare's 63-character label limit. */
export function validateWorkerSlug(slug: string, relativePath: string): Effect.Effect<string, string> {
  if (slug.length === 0 || slug.length > MAX_WORKER_SLUG_LENGTH || !WORKER_SLUG_PATTERN.test(slug)) {
    return Effect.fail(
      `Invalid Worker entrypoint name "${slug}" at ${relativePath}: Worker filenames must be lowercase kebab-case matching [a-z0-9-]+ (1-${MAX_WORKER_SLUG_LENGTH} chars, no leading/trailing/consecutive hyphens).`,
    );
  }
  return Effect.succeed(slug);
}

function toPosixRelative(rootDir: string, absolutePath: string): string {
  return relative(rootDir, absolutePath).split(sep).join(posix.sep);
}

function loaderForFilePath(filePath: string): "ts" | "tsx" | "js" | "jsx" {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".tsx") return "tsx";
  if (ext === ".jsx") return "jsx";
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return "js";
  return "ts";
}

function scanModuleExports(sourceText: string, filePath: string): Effect.Effect<ReadonlyArray<string>, string> {
  return Effect.try({
    try: () => new Bun.Transpiler({ loader: loaderForFilePath(filePath) }).scan(sourceText).exports,
    catch: (cause) => `Failed to parse TypeScript in ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });
}

/** Returns true when `sourceText` has a runtime import/re-export targeting a `cloudflare:*` virtual module (e.g. `cloudflare:workers`). */
export function hasCloudflareVirtualModuleImport(sourceText: string, filePath: string): Effect.Effect<boolean, string> {
  return Effect.try({
    try: () =>
      new Bun.Transpiler({ loader: loaderForFilePath(filePath) })
        .scan(sourceText)
        .imports.some((entry) => entry.path.startsWith(CLOUDFLARE_VIRTUAL_MODULE_PREFIX)),
    catch: (cause) => `Failed to parse TypeScript in ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });
}

/** Synchronously scans exported names from a Worker module file without executing it in Bun. */
export function scanWorkerExportsSync(filePath: string): ReadonlyArray<string> {
  const sourceText = readFileSync(filePath, "utf8");
  return new Bun.Transpiler({ loader: loaderForFilePath(filePath) }).scan(sourceText).exports;
}

function isRegularFile(candidatePath: string): boolean {
  return existsSync(candidatePath) && statSync(candidatePath).isFile();
}

function resolveLocalImportPath(fromFile: string, specifier: string): Option.Option<string> {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    return Option.none();
  }
  const base = resolve(dirname(fromFile), specifier);
  const candidates: Array<string> = [base];

  if (base.endsWith(".js")) {
    const stem = base.slice(0, -".js".length);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  } else if (base.endsWith(".mjs")) {
    candidates.push(`${base.slice(0, -".mjs".length)}.mts`);
  } else if (base.endsWith(".cjs")) {
    candidates.push(`${base.slice(0, -".cjs".length)}.cts`);
  }

  candidates.push(
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.js`,
    `${base}.mjs`,
    resolve(base, "index.ts"),
    resolve(base, "index.tsx"),
    resolve(base, "index.mts"),
    resolve(base, "index.js"),
    resolve(base, "index.mjs"),
  );

  for (const candidate of candidates) {
    if (isRegularFile(candidate)) {
      return Option.some(candidate);
    }
  }
  return Option.none();
}

function readFileImportsSync(filePath: string): ReadonlyArray<{ readonly path: string }> {
  try {
    const sourceText = readFileSync(filePath, "utf8");
    return new Bun.Transpiler({ loader: loaderForFilePath(filePath) }).scan(sourceText).imports;
  } catch {
    return [];
  }
}

/**
 * Synchronously scans a Worker entrypoint and its local relative import graph to detect runtime imports of
 * Cloudflare virtual modules (e.g. `cloudflare:workers`, `cloudflare:sockets`), so `registerDiscoveredWorkers`
 * can register the Worker externally without crashing Bun's module loader.
 */
export function workerImportsCloudflareVirtualModuleSync(entryAbsolutePath: string): boolean {
  const visited = new Set<string>();
  const queue: Array<string> = [resolve(entryAbsolutePath)];

  while (queue.length > 0) {
    const maybeCurrent = Option.fromUndefinedOr(queue.shift());
    if (Option.isNone(maybeCurrent)) continue;
    const current = maybeCurrent.value;
    if (visited.has(current) || !isRegularFile(current)) continue;
    visited.add(current);

    for (const entry of readFileImportsSync(current)) {
      if (entry.path.startsWith(CLOUDFLARE_VIRTUAL_MODULE_PREFIX)) {
        return true;
      }
      const maybeResolved = resolveLocalImportPath(current, entry.path);
      if (Option.isSome(maybeResolved) && !visited.has(maybeResolved.value)) {
        queue.push(maybeResolved.value);
      }
    }
  }

  return false;
}

/**
 * Synchronous Worker discovery helper for use inside Alchemy stack definitions.
 * Discovers top-level `*.ts` files in `src/workers/` (ignoring subdirectories, `*.test.ts`, `*.spec.ts`, and `*.d.ts`).
 */
export function discoverWorkersSync(rootDir: string, maybeWorkersDir: Option.Option<string> = Option.none()): ReadonlyArray<DiscoveredWorker> {
  const workersDirRel = Option.getOrElse(maybeWorkersDir, () => WORKERS_SOURCE_DIR);
  const workersDirAbs = resolve(rootDir, workersDirRel);
  if (!existsSync(workersDirAbs) || !statSync(workersDirAbs).isDirectory()) {
    throw new Error(
      `Workers directory "${workersDirRel}" does not exist at ${workersDirAbs}. Create at least one Worker file under ${workersDirRel}/<name>.ts.`,
    );
  }

  const entries = [...readdirSync(workersDirAbs)].sort();
  const discovered: Array<DiscoveredWorker> = [];
  for (const entry of entries) {
    const absolutePath = resolve(workersDirAbs, entry);
    if (!statSync(absolutePath).isFile()) continue;
    if (!entry.endsWith(".ts") || isIgnoredWorkerFile(entry)) continue;

    const slug = entry.slice(0, -".ts".length);
    const relativePath = toPosixRelative(rootDir, absolutePath);
    if (slug.length === 0 || slug.length > MAX_WORKER_SLUG_LENGTH || !WORKER_SLUG_PATTERN.test(slug)) {
      throw new Error(
        `Invalid Worker entrypoint name "${slug}" at ${relativePath}: Worker filenames must be lowercase kebab-case matching [a-z0-9-]+ (1-${MAX_WORKER_SLUG_LENGTH} chars).`,
      );
    }
    discovered.push({
      name: slug,
      logicalId: workerSlugToLogicalId(slug),
      relativePath,
      absolutePath,
      fileName: entry,
    });
  }

  if (discovered.length === 0) {
    throw new Error(`No Worker entrypoints found in "${workersDirRel}" (${workersDirAbs}). Add at least one ${workersDirRel}/<name>.ts Worker file.`);
  }

  return discovered;
}

/**
 * Discovers top-level Worker entrypoints under `src/workers/*.ts` (or `maybeWorkersDir`),
 * ignoring subdirectories, non-`.ts` files, `*.test.ts`, `*.spec.ts`, and `*.d.ts`, and validates every Worker slug.
 */
export function discoverWorkers(
  rootDir: string,
  maybeWorkersDir: Option.Option<string> = Option.none(),
): Effect.Effect<ReadonlyArray<DiscoveredWorker>, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workersDirRel = Option.getOrElse(maybeWorkersDir, () => WORKERS_SOURCE_DIR);
    const workersDirAbs = resolve(rootDir, workersDirRel);

    const exists = yield* pipe(
      fs.exists(workersDirAbs),
      Effect.mapError((e) => `Cannot check ${workersDirAbs}: ${e.message}`),
    );
    if (!exists) {
      return yield* Effect.fail(
        `Workers directory "${workersDirRel}" does not exist at ${workersDirAbs}. Create at least one Worker file under ${workersDirRel}/<name>.ts.`,
      );
    }

    const dirStat = yield* pipe(
      fs.stat(workersDirAbs),
      Effect.mapError((e) => `Cannot stat ${workersDirAbs}: ${e.message}`),
    );
    if (dirStat.type !== "Directory") {
      return yield* Effect.fail(`Expected "${workersDirRel}" at ${workersDirAbs} to be a directory, found ${dirStat.type}.`);
    }

    const entries = [
      ...(yield* pipe(
        fs.readDirectory(workersDirAbs),
        Effect.mapError((e) => `Cannot read ${workersDirAbs}: ${e.message}`),
      )),
    ].sort();

    const discovered: Array<DiscoveredWorker> = [];
    for (const entry of entries) {
      const absolutePath = resolve(workersDirAbs, entry);
      const stat = yield* pipe(
        fs.stat(absolutePath),
        Effect.mapError((e) => `Cannot stat ${absolutePath}: ${e.message}`),
      );
      if (stat.type !== "File") continue;
      if (!entry.endsWith(".ts") || isIgnoredWorkerFile(entry)) continue;

      const slug = entry.slice(0, -".ts".length);
      const relativePath = toPosixRelative(rootDir, absolutePath);
      yield* validateWorkerSlug(slug, relativePath);

      discovered.push({
        name: slug,
        logicalId: workerSlugToLogicalId(slug),
        relativePath,
        absolutePath,
        fileName: entry,
      });
    }

    if (discovered.length === 0) {
      return yield* Effect.fail(
        `No Worker entrypoints found in "${workersDirRel}" (${workersDirAbs}). Add at least one ${workersDirRel}/<name>.ts Worker file.`,
      );
    }

    return discovered;
  });
}

/**
 * Validates that a discovered Worker file parses cleanly as TypeScript and exports a Worker
 * (either a `default` export or a named Alchemy `Cloudflare.Worker` export).
 */
export function validateWorkerEntrypoint(worker: DiscoveredWorker): Effect.Effect<ValidatedWorker, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const sourceText = yield* pipe(
      fs.readFileString(worker.absolutePath),
      Effect.mapError((e) => `Cannot read Worker entrypoint ${worker.relativePath}: ${e.message}`),
    );
    const exports = yield* scanModuleExports(sourceText, worker.relativePath);
    if (exports.includes("default")) {
      return {
        ...worker,
        exportKind: "default" as const,
        exports,
      };
    }
    if (exports.length > 0 && NAMED_ALCHEMY_WORKER_EXPORT_PATTERN.test(sourceText)) {
      return {
        ...worker,
        exportKind: "named-alchemy-worker" as const,
        exports,
      };
    }
    return yield* Effect.fail(
      `Worker entrypoint ${worker.relativePath} does not export a Worker. Export an Alchemy Cloudflare.Worker (or standard fetch handler) as \`export default\`, or export a named \`Cloudflare.Worker\` declaration.`,
    );
  });
}

/** Discovers all Worker entrypoints in `src/workers/*.ts` and validates every file's name and exports. */
export function discoverAndValidateWorkers(
  rootDir: string,
  maybeWorkersDir: Option.Option<string> = Option.none(),
): Effect.Effect<ReadonlyArray<ValidatedWorker>, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const discovered = yield* discoverWorkers(rootDir, maybeWorkersDir);
    return yield* Effect.forEach(discovered, validateWorkerEntrypoint);
  });
}

/** Validates that the Alchemy stack entrypoint (`alchemy.run.ts` by default) exists, parses cleanly, and has a `default` export. */
export function validateStackEntrypoint(
  rootDir: string,
  maybeStackEntrypoint: Option.Option<string> = Option.none(),
): Effect.Effect<ValidatedStackEntrypoint, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stackRel = Option.getOrElse(maybeStackEntrypoint, () => DEFAULT_STACK_ENTRYPOINT);
    const stackAbs = resolve(rootDir, stackRel);
    const exists = yield* pipe(
      fs.exists(stackAbs),
      Effect.mapError((e) => `Cannot check ${stackAbs}: ${e.message}`),
    );
    if (!exists) {
      return yield* Effect.fail(
        `Alchemy stack entrypoint "${stackRel}" is missing at ${stackAbs}. Create ${stackRel} exporting a default stack via \`defineCloudflareBackend(...)\` or \`Alchemy.Stack(...)\`.`,
      );
    }

    const stat = yield* pipe(
      fs.stat(stackAbs),
      Effect.mapError((e) => `Cannot stat ${stackAbs}: ${e.message}`),
    );
    if (stat.type !== "File") {
      return yield* Effect.fail(`Expected Alchemy stack entrypoint "${stackRel}" at ${stackAbs} to be a file, found ${stat.type}.`);
    }

    const sourceText = yield* pipe(
      fs.readFileString(stackAbs),
      Effect.mapError((e) => `Cannot read ${stackRel}: ${e.message}`),
    );
    const exports = yield* scanModuleExports(sourceText, stackRel);
    if (!exports.includes("default") && !DEFAULT_STACK_EXPORT_PATTERN.test(sourceText)) {
      return yield* Effect.fail(
        `Alchemy stack entrypoint "${stackRel}" must have a default export (e.g. \`export default defineCloudflareBackend("my-backend")\`).`,
      );
    }

    return {
      relativePath: toPosixRelative(rootDir, stackAbs),
      absolutePath: stackAbs,
    };
  });
}
