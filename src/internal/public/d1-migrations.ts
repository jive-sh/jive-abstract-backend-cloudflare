import { Array as Arr, Effect, FileSystem, Option, Record, pipe } from "effect";
import { resolve } from "node:path";
import { DEFAULT_MIGRATIONS_DIR, type D1MigrationsConfig } from "./manifest";
import type { D1Database, WranglerConfig } from "./wrangler";

/** One D1 migration command step planned for deployment. */
export interface D1MigrationStep {
  readonly binding: string;
  readonly databaseName: string;
  readonly maybeDatabaseId: Option.Option<string>;
  readonly migrationsDir: string;
  readonly maybeWranglerEnv: Option.Option<string>;
  readonly args: ReadonlyArray<string>;
}

/** Inputs to `planD1Migrations`. */
export interface PlanD1MigrationsInput {
  readonly rootDir: string;
  readonly wrangler: WranglerConfig;
  readonly maybeD1Migrations: Option.Option<D1MigrationsConfig>;
  readonly maybeWranglerEnv: Option.Option<string>;
}

/** Selects the active D1 databases from `wrangler`, honoring `env.<name>.d1_databases` when `maybeWranglerEnv` is set. */
export function resolveD1Databases(wrangler: WranglerConfig, maybeWranglerEnv: Option.Option<string>): ReadonlyArray<D1Database> {
  if (Option.isSome(maybeWranglerEnv) && Option.isSome(wrangler.env)) {
    const maybeEnvConfig = Record.get(wrangler.env.value, maybeWranglerEnv.value);
    if (Option.isSome(maybeEnvConfig) && Option.isSome(maybeEnvConfig.value.d1_databases)) {
      return maybeEnvConfig.value.d1_databases.value;
    }
  }
  return Option.getOrElse(wrangler.d1_databases, (): ReadonlyArray<D1Database> => []);
}

function buildMigrationStep(db: D1Database, maybeWranglerEnv: Option.Option<string>): D1MigrationStep {
  const migrationsDir = Option.getOrElse(db.migrations_dir, () => DEFAULT_MIGRATIONS_DIR);
  const envArgs = Option.match(maybeWranglerEnv, {
    onNone: (): ReadonlyArray<string> => [],
    onSome: (wranglerEnv): ReadonlyArray<string> => ["--env", wranglerEnv],
  });
  return {
    binding: db.binding,
    databaseName: db.database_name,
    maybeDatabaseId: db.database_id,
    migrationsDir,
    maybeWranglerEnv,
    args: ["d1", "migrations", "apply", db.database_name, "--remote", ...envArgs],
  };
}

/**
 * Selects which configured D1 databases should have migrations applied based on `jive.cloudflare.d1Migrations`
 * without inspecting the filesystem.
 * - `Option.some(false)`: returns `[]`.
 * - `Option.some(string[])`: matches each requested name against `database_name` or `binding` (failing on unknown names).
 * - `Option.none()` or `Option.some(true)`: returns all configured D1 databases.
 */
export function resolveD1MigrationTargets(
  databases: ReadonlyArray<D1Database>,
  maybeD1Migrations: Option.Option<D1MigrationsConfig>,
): Effect.Effect<ReadonlyArray<D1Database>, string> {
  if (Option.isSome(maybeD1Migrations)) {
    const setting = maybeD1Migrations.value;
    if (setting === false) {
      return Effect.succeed([]);
    }
    if (Array.isArray(setting)) {
      const selected: Array<D1Database> = [];
      for (const requested of setting) {
        const maybeMatch = Arr.findFirst(databases, (db) => db.database_name === requested || db.binding === requested);
        if (Option.isNone(maybeMatch)) {
          const available = databases.map((db) => `${db.database_name} (binding ${db.binding})`).join(", ");
          return Effect.fail(
            `jive.cloudflare.d1Migrations names "${requested}", which does not match any configured d1_databases entry` +
              (available.length > 0 ? ` (found: ${available})` : " (no d1_databases declared in Wrangler config)"),
          );
        }
        selected.push(maybeMatch.value);
      }
      return Effect.succeed(selected);
    }
  }
  return Effect.succeed(databases);
}

function hasSqlMigrations(rootDir: string, migrationsDir: string): Effect.Effect<boolean, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const fullPath = resolve(rootDir, migrationsDir);
    const exists = yield* pipe(
      fs.exists(fullPath),
      Effect.mapError((e) => `Cannot check migrations directory ${fullPath}: ${e.message}`),
    );
    if (!exists) return false;
    const stat = yield* pipe(
      fs.stat(fullPath),
      Effect.mapError((e) => `Cannot stat migrations directory ${fullPath}: ${e.message}`),
    );
    if (stat.type !== "Directory") return false;
    const entries = yield* pipe(
      fs.readDirectory(fullPath),
      Effect.mapError((e) => `Cannot read migrations directory ${fullPath}: ${e.message}`),
    );
    return entries.some((entry) => entry.toLowerCase().endsWith(".sql"));
  });
}

/**
 * Plans the exact `wrangler d1 migrations apply <database> --remote` commands to run before `wrangler deploy`.
 *
 * When `jive.cloudflare.d1Migrations` is omitted (`Option.none()`), a D1 database is included only if its
 * migrations directory exists and contains at least one `.sql` file. When explicitly enabled (`true` or a list
 * of database names), every targeted database's migrations directory must exist.
 */
export function planD1Migrations(input: PlanD1MigrationsInput): Effect.Effect<ReadonlyArray<D1MigrationStep>, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const databases = resolveD1Databases(input.wrangler, input.maybeWranglerEnv);
    const targets = yield* resolveD1MigrationTargets(databases, input.maybeD1Migrations);
    if (targets.length === 0) return [];

    const explicit = Option.isSome(input.maybeD1Migrations) && input.maybeD1Migrations.value !== false;
    const steps: Array<D1MigrationStep> = [];

    for (const db of targets) {
      const step = buildMigrationStep(db, input.maybeWranglerEnv);
      const hasMigrations = yield* hasSqlMigrations(input.rootDir, step.migrationsDir);
      if (hasMigrations) {
        steps.push(step);
      } else if (explicit) {
        return yield* Effect.fail(`D1 migrations are explicitly enabled for "${db.database_name}", but "${step.migrationsDir}" has no .sql migration files`);
      }
    }

    return steps;
  });
}
