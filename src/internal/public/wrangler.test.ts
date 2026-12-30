import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Option } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPlaintextSecrets, formatPlaintextSecretFindings, loadWranglerConfig, parseWranglerConfigText } from "./wrangler";

describe("parseWranglerConfigText", () => {
  test("parses valid JSONC with comments, trailing commas, routes, vars, and D1 databases", async () => {
    const jsonc = `{
      // Worker name comment
      "name": "jive-edge",
      "main": "src/index.ts",
      /* block comment */
      "compatibility_date": "2026-09-01",
      "workers_dev": false,
      "vars": {
        "ENVIRONMENT": "production",
        "PUBLIC_API_URL": "https://edge.jive.sh",
        "OAUTH_CLIENT_ID": "client_123",
      },
      "d1_databases": [
        {
          "binding": "DB",
          "database_name": "jive-edge-db",
          "database_id": "dfdfeddf-7624-4bb9-84f5-4044c2518736",
          "migrations_dir": "migrations",
        },
      ],
      "routes": [
        { "pattern": "edge.jive.sh", "custom_domain": true },
      ],
    }`;

    const config = await Effect.runPromise(parseWranglerConfigText(jsonc, "jsonc"));
    expect(config.name).toBe("jive-edge");
    expect(config.main).toBe("src/index.ts");
    expect(config.compatibility_date).toBe("2026-09-01");
    expect(Option.getOrElse(config.d1_databases, () => [])).toHaveLength(1);
    expect(findPlaintextSecrets(config)).toEqual([]);
  });

  test("parses valid TOML with [vars] and [[d1_databases]]", async () => {
    const toml = `
name = "jive-edge-toml"
main = "src/worker.ts"
compatibility_date = "2026-10-15"

[vars]
LOG_LEVEL = "info"
PUBLIC_KEY = "pk_public_12345"

[[d1_databases]]
binding = "DB"
database_name = "edge-db"
database_id = "11111111-2222-3333-4444-555555555555"
`;

    const config = await Effect.runPromise(parseWranglerConfigText(toml, "toml"));
    expect(config.name).toBe("jive-edge-toml");
    expect(config.main).toBe("src/worker.ts");
    expect(config.compatibility_date).toBe("2026-10-15");
    expect(Option.getOrElse(config.d1_databases, () => [])).toHaveLength(1);
    expect(findPlaintextSecrets(config)).toEqual([]);
  });

  test("rejects missing required fields (name, main, compatibility_date)", async () => {
    const missingMain = `{ "name": "edge", "compatibility_date": "2026-09-01" }`;
    const missingName = `{ "main": "src/index.ts", "compatibility_date": "2026-09-01" }`;
    const missingDate = `{ "name": "edge", "main": "src/index.ts" }`;

    const errMain = await Effect.runPromise(Effect.flip(parseWranglerConfigText(missingMain, "jsonc")));
    const errName = await Effect.runPromise(Effect.flip(parseWranglerConfigText(missingName, "jsonc")));
    const errDate = await Effect.runPromise(Effect.flip(parseWranglerConfigText(missingDate, "jsonc")));

    expect(errMain).toContain("main");
    expect(errName).toContain("name");
    expect(errDate).toContain("compatibility_date");
  });

  test("rejects invalid compatibility_date and invalid worker name", async () => {
    const badDate = `{ "name": "edge", "main": "src/index.ts", "compatibility_date": "2026-02-30" }`;
    const badName = `{ "name": "Edge Worker!", "main": "src/index.ts", "compatibility_date": "2026-09-01" }`;

    const errDate = await Effect.runPromise(Effect.flip(parseWranglerConfigText(badDate, "jsonc")));
    const errName = await Effect.runPromise(Effect.flip(parseWranglerConfigText(badName, "jsonc")));

    expect(errDate).toContain("compatibility_date");
    expect(errName).toContain("Worker name");
  });

  test("rejects malformed JSONC and TOML syntax", async () => {
    const badJsonc = `{ "name": "edge", `;
    const badToml = `name = [unclosed`;

    const errJsonc = await Effect.runPromise(Effect.flip(parseWranglerConfigText(badJsonc, "jsonc")));
    const errToml = await Effect.runPromise(Effect.flip(parseWranglerConfigText(badToml, "toml")));

    expect(errJsonc).toContain("not valid JSONC");
    expect(errToml).toContain("not valid TOML");
  });
});

describe("findPlaintextSecrets", () => {
  test("detects secret-named keys in top-level vars and env.*.vars", async () => {
    const toml = `
name = "edge"
main = "src/index.ts"
compatibility_date = "2026-09-01"

[vars]
API_SECRET = "super-secret"
JWT_TOKEN = "abc123"
SAFE_FLAG = "enabled"

[env.production.vars]
STRIPE_API_KEY = "something"
DB_PASSWORD = "hunter2"
`;

    const config = await Effect.runPromise(parseWranglerConfigText(toml, "toml"));
    const findings = findPlaintextSecrets(config);
    expect(findings.map((f) => `${f.scope}.${f.key}`)).toEqual([
      "vars.API_SECRET",
      "vars.JWT_TOKEN",
      "env.production.vars.STRIPE_API_KEY",
      "env.production.vars.DB_PASSWORD",
    ]);
    const formatted = formatPlaintextSecretFindings(findings, "wrangler.toml");
    expect(formatted).toContain("wrangler secret put API_SECRET");
  });

  test("detects secret-shaped values even under benign variable names", async () => {
    const jsonc = `{
      "name": "edge",
      "main": "src/index.ts",
      "compatibility_date": "2026-09-01",
      "vars": {
        "SERVICE_CONFIG": "sk_live_1234567890abcdefghij",
        "GITHUB_HANDLE": "ghp_1234567890abcdefghijkl",
        "ENDPOINT": "postgres://admin:supersecret@db.internal:5432/app"
      }
    }`;

    const config = await Effect.runPromise(parseWranglerConfigText(jsonc, "jsonc"));
    const findings = findPlaintextSecrets(config);
    expect(findings.map((f) => f.key)).toEqual(["SERVICE_CONFIG", "GITHUB_HANDLE", "ENDPOINT"]);
  });

  test("allows explicitly public identifiers and non-secret configuration", async () => {
    const jsonc = `{
      "name": "edge",
      "main": "src/index.ts",
      "compatibility_date": "2026-09-01",
      "vars": {
        "PUBLIC_API_KEY": "pk_public_value",
        "AUTH_ISSUER": "https://auth.jive.sh",
        "TOKEN_AUDIENCE": "jive-edge",
        "ENVIRONMENT": "production",
        "MAX_RETRIES": 3
      }
    }`;

    const config = await Effect.runPromise(parseWranglerConfigText(jsonc, "jsonc"));
    expect(findPlaintextSecrets(config)).toEqual([]);
  });
});

describe("loadWranglerConfig", () => {
  test("discovers wrangler.jsonc before wrangler.toml in a directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wrangler-test-"));
    try {
      writeFileSync(join(dir, "wrangler.jsonc"), `{ "name": "from-jsonc", "main": "src/index.ts", "compatibility_date": "2026-09-01" }\n`);
      writeFileSync(join(dir, "wrangler.toml"), `name = "from-toml"\nmain = "src/index.ts"\ncompatibility_date = "2026-09-01"\n`);

      const loaded = await Effect.runPromise(loadWranglerConfig(dir).pipe(Effect.provide(BunFileSystem.layer)));
      expect(loaded.format).toBe("jsonc");
      expect(loaded.config.name).toBe("from-jsonc");

      const explicitToml = await Effect.runPromise(loadWranglerConfig(dir, Option.some("wrangler.toml")).pipe(Effect.provide(BunFileSystem.layer)));
      expect(explicitToml.format).toBe("toml");
      expect(explicitToml.config.name).toBe("from-toml");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
