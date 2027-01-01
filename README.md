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
- **`cicd deploy`**: Authenticates through Jive organization CI sessions (`POST /ci/session` -> `connectors:discover` binding resolution for `backend-host.deployment` -> `connectors:issue`), polls D1 token readiness if configured (retrying transient HTTP `401`/`403` propagation delays), strips `ACTIONS_ID_TOKEN_REQUEST_*` from the child environment, and runs `alchemy deploy --yes --no-input --stage <stage>` under Bun.
- **`dev`**: Watches the package and keeps `package.schema.json` up to date while editing (`jive-backend-cloudflare dev`).

## Deployment Authentication & `jive.cloudflare` Configuration

In GitHub Actions CI (`id-token: write`), `jive-backend-cloudflare cicd deploy` resolves short-lived Cloudflare deploy credentials automatically through organization CI sessions:

1. **Session exchange**: Exchanges one GitHub Actions OIDC token (audience `jive-organization:<organization>`) at `POST <org>.convex.site/ci/session` for a stateless deploy-job session (`jive_org_ci.*`). When `JIVE_ORGANIZATION_HTTP_URL` is set, the organization HTTP origin is used directly without contacting the Jive directory; otherwise the organization deployment URL is resolved from `JIVE_DIRECTORY_URL` (default `https://api.jive.sh`). If `GITHUB_REPOSITORY_ID` is set, the returned `repository:<id>` holder is verified against it.
2. **Binding resolution**: Calls `connectors:discover` on the organization server with the CI session token and resolves the repository's bound `backend-host.deployment` connection (falling back to a matching `backend-host` provider default or sole active `backend-host.deployment` connection, and failing closed on disconnected/unavailable bindings or ambiguity). Hardcoded `cloudflare:<id>` connection IDs are no longer required — `jive.cloudflare.connection` and `JIVE_CLOUDFLARE_CONNECTION` are deprecated and ignored.
3. **Credential issuance & D1 readiness**: Calls `connectors:issue` with the CI session token and resolved connection ID for `{ resourceType: "deployment", instance: <deploymentName || packageName>, permission: "deploy" }`. For configured D1 database IDs (`d1DatabaseId`, `d1ReadinessDatabaseIds`, or `JIVE_CLOUDFLARE_D1_READINESS_IDS`), polls Cloudflare D1 (`SELECT 1`) until HTTP 200 (retrying transient HTTP 401/403 token propagation delays), then strips `ACTIONS_ID_TOKEN_REQUEST_*` before spawning Alchemy.
4. **No static `CLOUDFLARE_API_TOKEN` in CI**: Static `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` environment fallback is retired and refused in CI (`GITHUB_ACTIONS=true`, `CI=true`, or OIDC env vars present). They remain supported only for local developer deploys outside CI.

Example `package.json` configuration (no hardcoded `connection` ID or static Cloudflare repository secrets required):

```json
{
  "jive": {
    "cloudflare": {
      "organization": "jive-sh",
      "deploymentName": "my-backend",
      "url": "https://my-backend.example.com/",
      "environments": {
        "Production": {
          "adopt": true
        }
      }
    }
  }
}
```

## Library Exports

`jive-abstract-backend-cloudflare` exports Alchemy stack helpers (`defineCloudflareBackend`, `createCloudflareStack`, `registerDiscoveredWorkers`, `resolveBackendStateLayer`), `src/workers/*.ts` discovery & validation, plaintext secret auditing, `backendAuditPhase`, CI/CD plan computation, organization CI session Cloudflare credential resolution & binding lookup, D1 token-readiness polling, and build/deploy orchestration.
