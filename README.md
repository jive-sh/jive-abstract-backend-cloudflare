# jive-abstract-backend-cloudflare

A [Jive](https://github.com/jive-sh/jive) abstract for Effect-native Cloudflare backends built on [Alchemy](https://alchemy.run) (`alchemy@2.0.0-beta.88` + `@alchemy.run/cloudflare@2.0.0-beta.88`) and `src/workers/*.ts` Worker entrypoint discovery.

A Cloudflare backend package extends this abstract by pointing its six `jive:cicd:*` scripts at `jive-backend-cloudflare` (`"jive:cicd:build": "jive-backend-cloudflare cicd build"`), and `jive create backend-cloudflare` scaffolds an Alchemy-native starter service from [`src/template/`](src/template).

## Worker Convention (`src/workers/*.ts`)

Place each Cloudflare Worker in `src/workers/<name>.ts` (lowercase kebab-case `[a-z0-9-]+`; `*.test.ts`, `*.spec.ts`, `*.d.ts`, and subdirectories are ignored). Each file exports an Effect-native `Cloudflare.Worker` (default or named export) or a standard fetch handler as `export default`.

In `alchemy.run.ts`, eliminate repeated Alchemy stack boilerplate with `defineCloudflareBackend` or `createCloudflareStack`:

```ts
import { defineCloudflareBackend } from "jive-abstract-backend-cloudflare";

export default defineCloudflareBackend("my-cloudflare-backend");
```

Need shared Cloudflare resources (D1 databases with Alchemy-managed SQL migrations, R2 buckets, KV namespaces, custom routes) alongside discovered Workers? Compose directly with `createCloudflareStack` and `registerDiscoveredWorkers`:

```ts
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect } from "effect";
import {
  createCloudflareStack,
  registerDiscoveredWorkers,
} from "jive-abstract-backend-cloudflare";

export default createCloudflareStack(
  "my-cloudflare-backend",
  Effect.gen(function* () {
    const db = yield* Cloudflare.D1.Database("Db", {
      migrations: "./migrations",
    });
    const workers = yield* registerDiscoveredWorkers();
    return { dbId: db.databaseId, workers };
  }),
);
```

## CI/CD Hooks & CLI (`jive-backend-cloudflare`)

- **`cicd build-plan`**: Validates `package.json` (`jive.cloudflare` included) and prints the Jive `BuildPlan` JSON.
- **`cicd build`**: Validates `package.json` and writes `package.schema.json` via `jive-abstract-library`'s `buildPackageManifest`, discovers and validates `src/workers/*.ts` and `alchemy.run.ts`, runs Alchemy verification/plan (live `alchemy plan --no-input` when Cloudflare credentials are present, or credential-free offline Alchemy stack evaluation and local plan in CI), and writes `dist/alchemy-build.json`.
- **`cicd audit`**: Built with `jive-abstract-library`'s `defineAuditCommand` (supporting `--all` / `JIVE_AUDIT_FULL=1`). Validates `package.json` (including exact `"$schema": "./package.schema.json"`) and `package.schema.json` freshness via `auditPackageManifest`, delegates to `jive-abstract-library`'s audit (`tsc --noEmit`, affected `bun test`, `renovate.json`, `bun lint`, `bun fmt`, and typed lint rules), and runs `backendAuditPhase` (`auditBackend`) to validate `alchemy.run.ts` + `src/workers/*.ts` conventions and reject hardcoded plaintext secrets.
- **`cicd deploy-plan`**: Computes the Jive `UnifiedDeployPlan` (or legacy `DeployPlan` when `JIVE_DEPLOY_ENVIRONMENT` is set) from `jive.cloudflare` configuration.
- **`cicd upload-artifacts`**: Verifies `dist/` and `dist/alchemy-build.json` before deployment.
- **`cicd deploy`**: Resolves Cloudflare credentials (`CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` or short-lived tokens issued via Jive OIDC `/ci/connectors/issue`) and runs `alchemy deploy --yes --no-input --stage <stage>` under Bun.
- **`dev`**: Watches the package and keeps `package.schema.json` up to date while editing (`jive-backend-cloudflare dev`).

## Library Exports

`jive-abstract-backend-cloudflare` exports Alchemy stack helpers (`defineCloudflareBackend`, `createCloudflareStack`, `registerDiscoveredWorkers`, `resolveBackendStateLayer`), `src/workers/*.ts` discovery & validation, plaintext secret auditing, `backendAuditPhase`, CI/CD plan computation, Cloudflare credential resolution, and build/deploy orchestration.
