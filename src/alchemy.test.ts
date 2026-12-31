import { describe, expect, test } from "bun:test";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import { Effect, Option } from "effect";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_CLOUDFLARE_BACKEND_OPTIONS,
  DEFAULT_REGISTER_WORKERS_OPTIONS,
  JIVE_ALCHEMY_OFFLINE_STATE_ENV,
  createCloudflareStack,
  defineCloudflareBackend,
  isCloudflareWorkerEffect,
  registerDiscoveredWorkers,
  resolveBackendStateLayer,
} from "./alchemy";

describe("Alchemy Cloudflare stack boilerplate helpers", () => {
  test("isCloudflareWorkerEffect detects Alchemy Worker declarations and rejects plain objects", () => {
    const worker = Cloudflare.Worker("TestWorker", {
      main: "./src/workers/api.ts",
    });
    expect(isCloudflareWorkerEffect(worker)).toBe(true);
    expect(isCloudflareWorkerEffect({ fetch: () => new Response("ok") })).toBe(false);
    expect(isCloudflareWorkerEffect(Effect.succeed("not a worker"))).toBe(false);
  });

  test("resolveBackendStateLayer switches between explicit, offline inMemory, explicit Cloudflare.state, and D1 state for env credentials", () => {
    const explicit = Alchemy.inMemoryState();
    expect(resolveBackendStateLayer(Option.some(explicit), Option.none(), {})).toBe(explicit);

    const offlineLayer = resolveBackendStateLayer(Option.none(), Option.none(), { [JIVE_ALCHEMY_OFFLINE_STATE_ENV]: "1" });
    expect(offlineLayer).toBeDefined();

    const liveLayer = resolveBackendStateLayer(Option.none(), Option.some({ workerName: "custom-state" }), {});
    expect(liveLayer).toBeDefined();

    const d1Layer = resolveBackendStateLayer(Option.none(), Option.none(), {
      CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      CLOUDFLARE_API_TOKEN: "test-token",
    });
    expect(d1Layer).toBeDefined();
  });

  test("defineCloudflareBackend discovers and registers Effect-native and plain fetch Workers in an Alchemy plan", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-alchemy-backend-"));
    try {
      symlinkSync(resolve(import.meta.dir, "..", "node_modules"), join(dir, "node_modules"));
      const workersDir = join(dir, "src", "workers");
      mkdirSync(workersDir, { recursive: true });
      writeFileSync(
        join(workersDir, "api.ts"),
        [
          'import * as Cloudflare from "@alchemy.run/cloudflare";',
          'import { Effect } from "effect";',
          'import * as HttpServerResponse from "effect/http/HttpServerResponse";',
          'export default class Api extends Cloudflare.Worker<Api>()("Api", { main: import.meta.url }, Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.text("ok")) })) {}',
        ].join("\n"),
      );
      writeFileSync(join(workersDir, "webhook.ts"), 'export default { fetch() { return new Response("hook"); } };\n');

      const stack = defineCloudflareBackend("test-cloudflare-backend", {
        ...DEFAULT_CLOUDFLARE_BACKEND_OPTIONS,
        maybeState: Option.some(Alchemy.inMemoryState()),
        maybeRootDir: Option.some(dir),
      });

      const planned = await Effect.runPromise(
        Alchemist.plan({
          stack,
          operation: "deploy",
          stage: "test",
          dev: true,
        }).pipe(Effect.scoped, Effect.provide(Alchemist.layer())),
      );

      expect(planned.stack).toEqual({
        name: "test-cloudflare-backend",
        stage: "test",
      });
      expect(planned.summary.create).toBe(2);
      expect(planned.resources.map((resource) => resource.fqn).sort()).toEqual(["Api", "Webhook"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("defineCloudflareBackend registers Workers importing cloudflare:workers (direct and transitive DurableObject) without crashing Bun", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-alchemy-virtual-workers-"));
    try {
      const workersDir = join(dir, "src", "workers");
      mkdirSync(workersDir, { recursive: true });
      writeFileSync(
        join(dir, "src", "hub.ts"),
        [
          'import { DurableObject } from "cloudflare:workers";',
          "export class SkillSyncHub extends DurableObject {",
          '  fetch(): Response { return new Response("hub"); }',
          "}",
        ].join("\n"),
      );
      writeFileSync(
        join(workersDir, "sync-api.ts"),
        ['export { SkillSyncHub } from "../hub";', 'export default { fetch() { return new Response("sync"); } };'].join("\n"),
      );
      writeFileSync(
        join(workersDir, "direct-do.ts"),
        [
          'import { DurableObject } from "cloudflare:workers";',
          "export class DirectObject extends DurableObject {}",
          'export default { fetch() { return new Response("direct"); } };',
        ].join("\n"),
      );

      const stack = defineCloudflareBackend("skill-sync-service", {
        ...DEFAULT_CLOUDFLARE_BACKEND_OPTIONS,
        maybeState: Option.some(Alchemy.inMemoryState()),
        maybeRootDir: Option.some(dir),
      });

      const planned = await Effect.runPromise(
        Alchemist.plan({
          stack,
          operation: "deploy",
          stage: "test",
          dev: true,
        }).pipe(Effect.scoped, Effect.provide(Alchemist.layer())),
      );

      expect(planned.summary.create).toBe(2);
      expect(planned.resources.map((resource) => resource.fqn).sort()).toEqual(["DirectDo", "SyncApi"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("registerDiscoveredWorkers mode: external registers Workers without evaluating modules in Bun", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-alchemy-external-mode-"));
    try {
      const workersDir = join(dir, "src", "workers");
      mkdirSync(workersDir, { recursive: true });
      writeFileSync(
        join(workersDir, "edge.ts"),
        'throw new Error("must not be evaluated at stack load time in external mode");\nexport default { fetch() { return new Response("edge"); } };\n',
      );

      const stack = defineCloudflareBackend("external-mode-backend", {
        ...DEFAULT_CLOUDFLARE_BACKEND_OPTIONS,
        maybeState: Option.some(Alchemy.inMemoryState()),
        maybeRootDir: Option.some(dir),
        mode: "external",
      });

      const planned = await Effect.runPromise(
        Alchemist.plan({
          stack,
          operation: "deploy",
          stage: "test",
          dev: true,
        }).pipe(Effect.scoped, Effect.provide(Alchemist.layer())),
      );

      expect(planned.summary.create).toBe(1);
      expect(planned.resources.map((resource) => resource.fqn)).toEqual(["Edge"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createCloudflareStack composes custom resources (D1) with registerDiscoveredWorkers without double-registering", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-alchemy-compose-"));
    try {
      const workersDir = join(dir, "src", "workers");
      mkdirSync(workersDir, { recursive: true });
      writeFileSync(join(workersDir, "api.ts"), 'export default { fetch() { return new Response("api"); } };\n');
      writeFileSync(join(workersDir, "jobs.ts"), 'export default { fetch() { return new Response("jobs"); } };\n');

      const stack = createCloudflareStack(
        "composed-backend",
        Effect.gen(function* () {
          const db = yield* Cloudflare.D1.Database("AppDb");
          const api = yield* Cloudflare.Worker("Api", {
            main: "./src/workers/api.ts",
            env: { DB: db },
          });
          const remaining = yield* registerDiscoveredWorkers({
            ...DEFAULT_REGISTER_WORKERS_OPTIONS,
            maybeRootDir: Option.some(dir),
          });
          return {
            dbId: db.databaseId,
            apiUrl: api.url,
            remainingCount: Object.keys(remaining).length,
          };
        }),
        {
          maybeProviders: Option.none(),
          maybeState: Option.some(Alchemy.inMemoryState()),
          maybeStateOptions: Option.none(),
          maybeSecrets: Option.none(),
        },
      );

      const planned = await Effect.runPromise(
        Alchemist.plan({
          stack,
          operation: "deploy",
          stage: "test",
          dev: true,
        }).pipe(Effect.scoped, Effect.provide(Alchemist.layer())),
      );

      expect(planned.summary.create).toBe(3);
      expect(planned.resources.map((resource) => resource.fqn).sort()).toEqual(["Api", "AppDb", "Jobs"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
