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

  test("resolveBackendStateLayer switches to inMemoryState when JIVE_ALCHEMY_OFFLINE_STATE=1", () => {
    const explicit = Alchemy.inMemoryState();
    expect(resolveBackendStateLayer(Option.some(explicit), Option.none(), {})).toBe(explicit);

    const offlineLayer = resolveBackendStateLayer(Option.none(), Option.none(), { [JIVE_ALCHEMY_OFFLINE_STATE_ENV]: "1" });
    expect(offlineLayer).toBeDefined();

    const liveLayer = resolveBackendStateLayer(Option.none(), Option.some({ workerName: "custom-state" }), {});
    expect(liveLayer).toBeDefined();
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
            maybeRootDir: Option.some(dir),
            maybeWorkersDir: Option.none(),
            workerProps: {},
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
