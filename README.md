# jive-abstract-backend-cloudflare

A [Jive](https://github.com/jive-sh/jive) abstract for Cloudflare Workers + D1 backends. A Cloudflare Worker package extends it by pointing its six `jive:cicd:*` scripts at this abstract's CLI, `jive-backend-cloudflare` (`"jive:cicd:build": "jive-backend-cloudflare cicd build"`), and `jive create backend-cloudflare` scaffolds a starter Worker + D1 service from [`src/template/`](src/template).

## CI/CD Hooks (`jive-backend-cloudflare cicd <hook>`)

- **`build-plan`**: Validates `package.json` (`jive.cloudflare` included) and prints the Jive `BuildPlan` JSON (`{ tasks: [{ id: "base", runsOn, requiredSecrets }], ordering: "parallel" }`).
- **`build`**: Parses and validates `wrangler.jsonc` / `wrangler.json` / `wrangler.toml` with Effect Schema, then runs `wrangler deploy --dry-run --outdir dist` to verify the Worker bundle builds cleanly without deploying.
- **`audit`**: Runs `jive-abstract-library`'s full audit (`tsc --noEmit`, `bun test`, `renovate.json`, `bun lint`, `bun fmt`, and typed lint rules), then validates the Wrangler config (`name`, `main`, `compatibility_date`) and rejects hardcoded plaintext secrets in `[vars]` / `"vars"`.
- **`deploy-plan`**: Computes the Jive `UnifiedDeployPlan` (or legacy `DeployPlan` when `JIVE_DEPLOY_ENVIRONMENT` is set) using `jive.cloudflare` configuration and Wrangler `routes` / `workers.dev` URLs.
- **`upload-artifacts`**: Verifies that the built Worker bundle in `dist/` exists and is non-empty.
- **`deploy`**: Resolves Cloudflare credentials (either from `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` or short-lived tokens issued via Jive OIDC `/ci/connectors/issue` following `jive-connector-cloudflare`'s `backend-host.deployment` pattern), applies configured D1 migrations (`wrangler d1 migrations apply <db> --remote`), and deploys the Worker (`wrangler deploy`).

## Library Exports

`jive-abstract-backend-cloudflare` also exports TypeScript helpers for Wrangler config validation, plaintext secret detection, D1 migration planning, CI/CD plan computation, and Worker deploy orchestration.
