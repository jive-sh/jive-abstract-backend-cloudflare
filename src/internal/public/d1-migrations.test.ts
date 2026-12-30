import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Option } from "effect";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planD1Migrations } from "./d1-migrations";
import { parseWranglerConfigText } from "./wrangler";

const SAMPLE_WRANGLER = `{
  "name": "edge",
  "main": "src/index.ts",
  "compatibility_date": "2026-09-01",
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "edge-primary-db",
      "database_id": "11111111-1111-1111-1111-111111111111"
    },
    {
      "binding": "ANALYTICS_DB",
      "database_name": "edge-analytics-db",
      "migrations_dir": "analytics-migrations"
    }
  ],
  "env": {
    "staging": {
      "d1_databases": [
        {
          "binding": "DB",
          "database_name": "edge-staging-db",
          "database_id": "22222222-2222-2222-2222-222222222222"
        }
      ]
    }
  }
}`;

describe("planD1Migrations", () => {
  test("auto-plans migrations only for D1 databases whose migrations directory contains SQL files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "d1-plan-test-"));
    try {
      mkdirSync(join(dir, "migrations"), { recursive: true });
      writeFileSync(join(dir, "migrations", "0001_init.sql"), "CREATE TABLE t (id INT);\n");

      const wrangler = await Effect.runPromise(parseWranglerConfigText(SAMPLE_WRANGLER, "jsonc"));
      const steps = await Effect.runPromise(
        planD1Migrations({
          rootDir: dir,
          wrangler,
          maybeD1Migrations: Option.none(),
          maybeWranglerEnv: Option.none(),
        }).pipe(Effect.provide(BunFileSystem.layer)),
      );

      expect(steps).toHaveLength(1);
      const maybeFirst = Option.fromUndefinedOr(steps[0]);
      expect(Option.isSome(maybeFirst)).toBe(true);
      if (Option.isSome(maybeFirst)) {
        expect(maybeFirst.value.databaseName).toBe("edge-primary-db");
        expect(maybeFirst.value.args).toEqual(["d1", "migrations", "apply", "edge-primary-db", "--remote"]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns no steps when d1Migrations is false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "d1-plan-test-"));
    try {
      mkdirSync(join(dir, "migrations"), { recursive: true });
      writeFileSync(join(dir, "migrations", "0001_init.sql"), "CREATE TABLE t (id INT);\n");

      const wrangler = await Effect.runPromise(parseWranglerConfigText(SAMPLE_WRANGLER, "jsonc"));
      const steps = await Effect.runPromise(
        planD1Migrations({
          rootDir: dir,
          wrangler,
          maybeD1Migrations: Option.some(false),
          maybeWranglerEnv: Option.none(),
        }).pipe(Effect.provide(BunFileSystem.layer)),
      );

      expect(steps).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("supports selecting databases by name or binding and passes --env when targeting a wrangler env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "d1-plan-test-"));
    try {
      mkdirSync(join(dir, "migrations"), { recursive: true });
      writeFileSync(join(dir, "migrations", "0001_init.sql"), "CREATE TABLE t (id INT);\n");
      mkdirSync(join(dir, "analytics-migrations"), { recursive: true });
      writeFileSync(join(dir, "analytics-migrations", "0001_events.sql"), "CREATE TABLE e (id INT);\n");

      const wrangler = await Effect.runPromise(parseWranglerConfigText(SAMPLE_WRANGLER, "jsonc"));
      const byBinding = await Effect.runPromise(
        planD1Migrations({
          rootDir: dir,
          wrangler,
          maybeD1Migrations: Option.some(["ANALYTICS_DB", "edge-primary-db"]),
          maybeWranglerEnv: Option.none(),
        }).pipe(Effect.provide(BunFileSystem.layer)),
      );
      expect(byBinding.map((s) => s.databaseName)).toEqual(["edge-analytics-db", "edge-primary-db"]);

      const stagingSteps = await Effect.runPromise(
        planD1Migrations({
          rootDir: dir,
          wrangler,
          maybeD1Migrations: Option.some(true),
          maybeWranglerEnv: Option.some("staging"),
        }).pipe(Effect.provide(BunFileSystem.layer)),
      );
      expect(stagingSteps).toHaveLength(1);
      const maybeStaging = Option.fromUndefinedOr(stagingSteps[0]);
      expect(Option.isSome(maybeStaging)).toBe(true);
      if (Option.isSome(maybeStaging)) {
        expect(maybeStaging.value.args).toEqual(["d1", "migrations", "apply", "edge-staging-db", "--remote", "--env", "staging"]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails when explicitly enabled for an unknown database or missing SQL migrations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "d1-plan-test-"));
    try {
      const wrangler = await Effect.runPromise(parseWranglerConfigText(SAMPLE_WRANGLER, "jsonc"));

      const unknownErr = await Effect.runPromise(
        Effect.flip(
          planD1Migrations({
            rootDir: dir,
            wrangler,
            maybeD1Migrations: Option.some(["nonexistent-db"]),
            maybeWranglerEnv: Option.none(),
          }).pipe(Effect.provide(BunFileSystem.layer)),
        ),
      );
      expect(unknownErr).toContain("nonexistent-db");

      const missingSqlErr = await Effect.runPromise(
        Effect.flip(
          planD1Migrations({
            rootDir: dir,
            wrangler,
            maybeD1Migrations: Option.some(true),
            maybeWranglerEnv: Option.none(),
          }).pipe(Effect.provide(BunFileSystem.layer)),
        ),
      );
      expect(missingSqlErr).toContain("no .sql migration files");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
