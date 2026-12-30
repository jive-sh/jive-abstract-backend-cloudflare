import { Array as Arr, Effect, FileSystem, Option, Schema, SchemaIssue, pipe } from "effect";
import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser";
import { extname, resolve } from "node:path";

/** Standard Wrangler configuration filenames searched in priority order. */
export const WRANGLER_CONFIG_FILENAMES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"] as const;

export type WranglerConfigFormat = "jsonc" | "json" | "toml";

const WORKER_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-_]{0,61}[a-z0-9])?$/;
const COMPATIBILITY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const WorkerNameSchema = Schema.NonEmptyString.check(
  Schema.makeFilter((name: string) =>
    WORKER_NAME_PATTERN.test(name)
      ? true
      : `Worker name "${name}" must contain only lowercase letters, digits, hyphens, or underscores (1-63 chars, starting and ending with alphanumeric)`,
  ),
);

const CompatibilityDateSchema = Schema.NonEmptyString.check(
  Schema.makeFilter((date: string) => {
    if (!COMPATIBILITY_DATE_PATTERN.test(date)) {
      return `compatibility_date "${date}" must be in YYYY-MM-DD format`;
    }
    const parsed = new Date(`${date}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      return `compatibility_date "${date}" is not a valid calendar date`;
    }
    return true;
  }),
);

/** D1 database binding entry inside a Wrangler configuration. */
export const D1DatabaseSchema = Schema.Struct({
  binding: Schema.NonEmptyString,
  database_name: Schema.NonEmptyString,
  database_id: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  migrations_dir: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  migrations_table: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
});
export type D1Database = typeof D1DatabaseSchema.Type;

/** Route entry inside a Wrangler configuration (either a string pattern or a route object). */
export const RouteSchema = Schema.Union([
  Schema.NonEmptyString,
  Schema.Struct({
    pattern: Schema.NonEmptyString,
    custom_domain: Schema.OptionFromOptionalKey(Schema.Boolean),
    zone_name: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
    zone_id: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  }),
]);
export type Route = typeof RouteSchema.Type;

const VarsSchema = Schema.Record(Schema.String, Schema.Unknown);

/** Per-environment override block under `env.<name>` in a Wrangler configuration. */
export const WranglerEnvOverrideSchema = Schema.Struct({
  name: Schema.OptionFromOptionalKey(WorkerNameSchema),
  vars: Schema.OptionFromOptionalKey(VarsSchema),
  d1_databases: Schema.OptionFromOptionalKey(Schema.Array(D1DatabaseSchema)),
  routes: Schema.OptionFromOptionalKey(Schema.Array(RouteSchema)),
  route: Schema.OptionFromOptionalKey(RouteSchema),
  workers_dev: Schema.OptionFromOptionalKey(Schema.Boolean),
});
export type WranglerEnvOverride = typeof WranglerEnvOverrideSchema.Type;

/** Validated Cloudflare Wrangler configuration (`wrangler.jsonc`, `wrangler.json`, or `wrangler.toml`). */
export const WranglerConfigSchema = Schema.Struct({
  name: WorkerNameSchema,
  main: Schema.NonEmptyString,
  compatibility_date: CompatibilityDateSchema,
  compatibility_flags: Schema.OptionFromOptionalKey(Schema.Array(Schema.NonEmptyString)),
  workers_dev: Schema.OptionFromOptionalKey(Schema.Boolean),
  account_id: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  vars: Schema.OptionFromOptionalKey(VarsSchema),
  d1_databases: Schema.OptionFromOptionalKey(Schema.Array(D1DatabaseSchema)),
  routes: Schema.OptionFromOptionalKey(Schema.Array(RouteSchema)),
  route: Schema.OptionFromOptionalKey(RouteSchema),
  env: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, WranglerEnvOverrideSchema)),
});
export type WranglerConfig = typeof WranglerConfigSchema.Type;

/** Result of locating, parsing, and validating a Wrangler config file on disk. */
export interface LoadedWranglerConfig {
  readonly filePath: string;
  readonly format: WranglerConfigFormat;
  readonly config: WranglerConfig;
}

/** One detected plaintext secret violation inside Wrangler `[vars]` / `"vars"`. */
export interface PlaintextSecretFinding {
  readonly scope: string;
  readonly key: string;
  readonly reason: string;
}

const formatSchemaError = SchemaIssue.makeFormatterDefault();

/** Safe variable names that look somewhat similar to key/token patterns but represent public identifiers. */
const SAFE_VAR_KEY_PATTERNS: ReadonlyArray<RegExp> = [
  /^PUBLIC_/i,
  /^NEXT_PUBLIC_/i,
  /^VITE_PUBLIC_/i,
  /_PUBLIC_KEY$/i,
  /^PUBLIC_KEY$/i,
  /_KEY_ID$/i,
  /^KEY_ID$/i,
  /^TOKEN_ISSUER$/i,
  /^TOKEN_AUDIENCE$/i,
  /^AUTH_URL$/i,
  /^AUTH_DOMAIN$/i,
  /^AUTH_ISSUER$/i,
  /^OAUTH_CLIENT_ID$/i,
  /^CLIENT_ID$/i,
];

/** Variable names in `[vars]` that must be stored via `wrangler secret put`, never in plaintext Wrangler config. */
const SECRET_VAR_KEY_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly label: string }> = [
  { pattern: /(?:^|_)SECRET(?:S)?(?:$|_)/i, label: "secret" },
  { pattern: /(?:^|_)TOKEN(?:S)?(?:$|_)/i, label: "token" },
  { pattern: /(?:^|_)PASSWORD(?:S)?(?:$|_)/i, label: "password" },
  { pattern: /(?:^|_)PASSWD(?:$|_)/i, label: "password" },
  { pattern: /(?:^|_)PASSKEY(?:$|_)/i, label: "passkey secret" },
  { pattern: /(?:^|_)API_?KEY(?:S)?(?:$|_)/i, label: "API key" },
  { pattern: /(?:^|_)ACCESS_?KEY(?:S)?(?:$|_)/i, label: "access key" },
  { pattern: /(?:^|_)PRIVATE_?KEY(?:S)?(?:$|_)/i, label: "private key" },
  { pattern: /(?:^|_)SIGNING_?KEY(?:S)?(?:$|_)/i, label: "signing key" },
  { pattern: /(?:^|_)ENCRYPTION_?KEY(?:S)?(?:$|_)/i, label: "encryption key" },
  { pattern: /(?:^|_)MASTER_?KEY(?:S)?(?:$|_)/i, label: "master key" },
  { pattern: /(?:^|_)CLIENT_?SECRET(?:$|_)/i, label: "client secret" },
  { pattern: /(?:^|_)CREDENTIAL(?:S)?(?:$|_)/i, label: "credential" },
  { pattern: /(?:^|_)AUTH_?HEADER(?:$|_)/i, label: "auth header" },
  { pattern: /(?:^|_)BEARER(?:$|_)/i, label: "bearer token" },
  { pattern: /(?:^|_)WEBHOOK_?SECRET(?:$|_)/i, label: "webhook secret" },
  { pattern: /(?:^|_)DATABASE_?URL(?:$|_)/i, label: "database URL with credentials" },
  { pattern: /(?:^|_)CONNECTION_?STRING(?:$|_)/i, label: "connection string" },
];

/** Value formats that strongly indicate a hardcoded credential or key regardless of variable name. */
const SECRET_VALUE_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly label: string }> = [
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, label: "PEM private key" },
  { pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/, label: "Stripe-style secret key" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, label: "GitHub token" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, label: "GitHub personal access token" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/, label: "AWS access key ID" },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, label: "Slack token" },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/, label: "Google API key" },
  { pattern: /\bnpm_[A-Za-z0-9]{20,}\b/, label: "npm token" },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, label: "JWT token" },
  { pattern: /^Bearer\s+\S{12,}$/i, label: "Bearer authorization value" },
  { pattern: /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@[^/\s]+/i, label: "URL containing embedded credentials" },
];

/** Infers the Wrangler config format from a file path extension. */
export function inferWranglerFormat(filePath: string): Effect.Effect<WranglerConfigFormat, string> {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".jsonc") return Effect.succeed("jsonc");
  if (ext === ".json") return Effect.succeed("json");
  if (ext === ".toml") return Effect.succeed("toml");
  return Effect.fail(`Unsupported Wrangler config extension "${ext}" for "${filePath}": expected .jsonc, .json, or .toml`);
}

/** Parses raw Wrangler config text (JSONC, JSON, or TOML) into an unknown object without schema validation. */
export function parseWranglerRawText(text: string, format: WranglerConfigFormat, subject = `wrangler.${format}`): Effect.Effect<unknown, string> {
  if (format === "toml") {
    return Effect.try({
      try: (): unknown => Bun.TOML.parse(text),
      catch: (cause) => `${subject} is not valid TOML: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }
  if (format === "json") {
    return Effect.try({
      try: (): unknown => JSON.parse(text),
      catch: (cause) => `${subject} is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }
  return Effect.sync(() => {
    const errors: Array<ParseError> = [];
    const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false });
    return { parsed, errors };
  }).pipe(
    Effect.flatMap(({ parsed, errors }) => {
      if (errors.length > 0) {
        const details = errors.map((err) => `${printParseErrorCode(err.error)} at offset ${err.offset}`).join("; ");
        return Effect.fail(`${subject} is not valid JSONC: ${details}`);
      }
      return Effect.succeed(parsed);
    }),
  );
}

/** Validates a decoded/parsed Wrangler config value against `WranglerConfigSchema`. */
export function validateWranglerConfig(raw: unknown, subject = "wrangler config"): Effect.Effect<WranglerConfig, string> {
  return pipe(
    Schema.decodeUnknownEffect(WranglerConfigSchema, { onExcessProperty: "ignore" })(raw),
    Effect.mapError((e) => `${subject} is invalid:\n${formatSchemaError(e.issue)}`),
  );
}

/** Parses and validates Wrangler config text (`jsonc`, `json`, or `toml`) against `WranglerConfigSchema`. */
export function parseWranglerConfigText(text: string, format: WranglerConfigFormat, subject = `wrangler.${format}`): Effect.Effect<WranglerConfig, string> {
  return pipe(
    parseWranglerRawText(text, format, subject),
    Effect.flatMap((raw) => validateWranglerConfig(raw, subject)),
  );
}

/** Finds the Wrangler config file inside `rootDir` (using `maybeExplicitPath` if provided, else searching standard names). */
export function findWranglerConfigFile(
  rootDir: string,
  maybeExplicitPath: Option.Option<string> = Option.none(),
): Effect.Effect<string, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    if (Option.isSome(maybeExplicitPath)) {
      const candidate = resolve(rootDir, maybeExplicitPath.value);
      const exists = yield* pipe(
        fs.exists(candidate),
        Effect.mapError((e) => `Cannot check ${candidate}: ${e.message}`),
      );
      if (!exists) {
        return yield* Effect.fail(`Configured Wrangler config "${maybeExplicitPath.value}" does not exist at ${candidate}`);
      }
      return candidate;
    }

    for (const filename of WRANGLER_CONFIG_FILENAMES) {
      const candidate = resolve(rootDir, filename);
      const exists = yield* pipe(
        fs.exists(candidate),
        Effect.mapError((e) => `Cannot check ${candidate}: ${e.message}`),
      );
      if (exists) return candidate;
    }

    return yield* Effect.fail(`No Wrangler configuration found in ${rootDir}: expected one of ${WRANGLER_CONFIG_FILENAMES.join(", ")}`);
  });
}

/** Locates, reads, parses, and validates the Wrangler configuration in `rootDir`. */
export function loadWranglerConfig(
  rootDir: string,
  maybeExplicitPath: Option.Option<string> = Option.none(),
): Effect.Effect<LoadedWranglerConfig, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* findWranglerConfigFile(rootDir, maybeExplicitPath);
    const format = yield* inferWranglerFormat(filePath);
    const text = yield* pipe(
      fs.readFileString(filePath),
      Effect.mapError((e) => `Cannot read ${filePath}: ${e.message}`),
    );
    const config = yield* parseWranglerConfigText(text, format, filePath);
    return { filePath, format, config };
  });
}

function collectSecretsFromVars(scope: string, vars: Readonly<Record<string, unknown>>): ReadonlyArray<PlaintextSecretFinding> {
  const findings: Array<PlaintextSecretFinding> = [];
  for (const [key, value] of Object.entries(vars)) {
    const isSafeKey = SAFE_VAR_KEY_PATTERNS.some((pattern) => pattern.test(key));
    const maybeKeyRule = isSafeKey ? Option.none() : Arr.findFirst(SECRET_VAR_KEY_PATTERNS, (rule) => rule.pattern.test(key));
    if (Option.isSome(maybeKeyRule)) {
      findings.push({
        scope,
        key,
        reason: `looks like a ${maybeKeyRule.value.label}; store secrets with "wrangler secret put ${key}" instead of plaintext [${scope}]`,
      });
      continue;
    }

    if (typeof value === "string") {
      const maybeValueRule = Arr.findFirst(SECRET_VALUE_PATTERNS, (rule) => rule.pattern.test(value));
      if (Option.isSome(maybeValueRule)) {
        findings.push({
          scope,
          key,
          reason: `value matches a hardcoded ${maybeValueRule.value.label}; move it out of [${scope}] into Worker secrets`,
        });
      }
    }
  }
  return findings;
}

/**
 * Inspects top-level `vars` and every `env.<name>.vars` in a validated Wrangler config and returns any
 * hardcoded plaintext secret findings.
 */
export function findPlaintextSecrets(config: WranglerConfig): ReadonlyArray<PlaintextSecretFinding> {
  const findings: Array<PlaintextSecretFinding> = [];

  if (Option.isSome(config.vars)) {
    findings.push(...collectSecretsFromVars("vars", config.vars.value));
  }

  if (Option.isSome(config.env)) {
    for (const [envName, envConfig] of Object.entries(config.env.value)) {
      if (Option.isSome(envConfig.vars)) {
        findings.push(...collectSecretsFromVars(`env.${envName}.vars`, envConfig.vars.value));
      }
    }
  }

  return findings;
}

/** Formats plaintext secret findings into an actionable error message. */
export function formatPlaintextSecretFindings(findings: ReadonlyArray<PlaintextSecretFinding>, subject = "wrangler config"): string {
  const lines = findings.map((finding) => `  - ${finding.scope}.${finding.key}: ${finding.reason}`);
  return `Plaintext secret(s) forbidden in ${subject}:\n${lines.join("\n")}`;
}
