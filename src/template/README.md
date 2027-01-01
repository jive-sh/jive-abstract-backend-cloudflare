# example-cloudflare-worker

An Effect-native Cloudflare backend powered by [Alchemy](https://alchemy.run) and [`jive-abstract-backend-cloudflare`](https://github.com/jive-sh/jive-abstract-backend-cloudflare).

## Structure

- [`alchemy.run.ts`](alchemy.run.ts): Alchemy stack definition using `defineCloudflareBackend("example-cloudflare-worker")`.
- [`src/workers/api.ts`](src/workers/api.ts): Effect-native Cloudflare Worker discovered automatically from `src/workers/*.ts`.
- [`test/api.test.ts`](test/api.test.ts): Unit tests for the `api` Worker handler.

## Development

```bash
bun install
bun run dev
bun test
```

## Jive CI/CD

All six Jive CI/CD hooks (`build-plan`, `build`, `audit`, `deploy-plan`, `upload-artifacts`, `deploy`) run through `jive-backend-cloudflare`:

- `bun run jive:cicd:build` validates `alchemy.run.ts` + `src/workers/*.ts` and runs Alchemy verification/plan.
- `bun run jive:cicd:audit` runs type-checking, tests, linting, formatting, Renovate validation, Worker checks, and plaintext secret auditing.
- `bun run jive:cicd:deploy` resolves short-lived Cloudflare credentials through Jive organization CI sessions (`POST /ci/session`, `connectors:discover`, `connectors:issue`) in CI (or local-only `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` outside CI) and runs `alchemy deploy`.
