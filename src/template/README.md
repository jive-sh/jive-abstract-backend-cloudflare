# example-cloudflare-worker

A Cloudflare Worker + D1 service built, audited, and deployed with [`jive-abstract-backend-cloudflare`](https://github.com/jive-sh/jive-abstract-backend-cloudflare).

## Scripts

- `bun run dev` — Run the Worker locally with `wrangler dev --local`
- `bun run jive:cicd:build` — Validate `wrangler.jsonc` and dry-run build the Worker bundle into `dist/`
- `bun run jive:cicd:audit` — Type-check, test, lint, format-check, and audit `wrangler.jsonc`
- `bun run jive:cicd:deploy` — Apply D1 migrations and deploy with `wrangler deploy`
