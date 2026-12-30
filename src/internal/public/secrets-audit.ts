import { Effect, FileSystem, Option, pipe } from "effect";

/** A hardcoded plaintext secret detected in `alchemy.run.ts` or a Worker entrypoint. */
export interface PlaintextSecretFinding {
  readonly filePath: string;
  readonly line: number;
  readonly key: string;
  readonly reason: string;
}

const SECRET_KEY_PATTERN =
  /(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASSWD|PWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|SIGNING_KEY|WEBHOOK_SECRET|ENCRYPTION_KEY|AUTH_KEY|BEARER|CREDENTIAL|DATABASE_URL|CONNECTION_STRING)(?:$|_)/i;

const SECRET_PROPERTY_LITERAL_PATTERN = /(?:["'`]([A-Za-z0-9_-]+)["'`]|([A-Za-z_$][\w$]*))\s*:\s*(["'`])((?:\\.|(?!\3)[^\\\r\n])+)\3/g;

const SECRET_ASSIGNMENT_LITERAL_PATTERN = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(["'`])((?:\\.|(?!\2)[^\\\r\n])+)\2/g;

const SECRET_VALUE_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  {
    label: "PEM private key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  { label: "AWS access key ID", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    label: "GitHub personal access token",
    pattern: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  {
    label: "Stripe live secret key",
    pattern: /\b(?:sk_live_|rk_live_)[A-Za-z0-9]{16,}\b/,
  },
  { label: "Slack API token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  {
    label: "Anthropic / OpenAI API key",
    pattern: /\b(?:sk-ant-|sk-proj-)[A-Za-z0-9_-]{20,}\b/,
  },
  { label: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

const PLACEHOLDER_VALUE_PATTERN = /^(?:example|placeholder|changeme|your[_-]|replace[_-]|dummy|test[_-]|fake[_-]|xxx+|\*+|\.{3}|<[^>]+>|\$\{[^}]+\})$/i;

function isCommentOnlyLine(trimmedLine: string): boolean {
  return trimmedLine.startsWith("//") || trimmedLine.startsWith("/*") || trimmedLine.startsWith("*");
}

function isLikelyPlaintextSecretValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (trimmed.length < 8) return false;
  if (trimmed.includes("${")) return false;
  if (PLACEHOLDER_VALUE_PATTERN.test(trimmed)) return false;
  return true;
}

/**
 * Audits a single TypeScript source string (`alchemy.run.ts` or `src/workers/*.ts`) for hardcoded plaintext secrets:
 * 1. Secret-named properties/variables assigned a hardcoded non-placeholder string literal (instead of `Config.redacted(...)` / Alchemy `Secrets`).
 * 2. Known high-confidence secret token formats (PEM private keys, AWS/GitHub/Stripe/Slack/AI/Google keys).
 */
export function findPlaintextSecretsInSource(filePath: string, sourceText: string): ReadonlyArray<PlaintextSecretFinding> {
  const findings: Array<PlaintextSecretFinding> = [];
  const lines = sourceText.split(/\r?\n/);

  for (const [index, lineText] of lines.entries()) {
    const lineNumber = index + 1;
    const trimmed = lineText.trim();
    if (trimmed.length === 0 || isCommentOnlyLine(trimmed)) continue;

    // Strip trailing single-line comment outside quotes conservatively when checking known tokens.
    let matchedToken = false;
    for (const rule of SECRET_VALUE_PATTERNS) {
      if (rule.pattern.test(lineText)) {
        findings.push({
          filePath,
          line: lineNumber,
          key: rule.label,
          reason: `Hardcoded ${rule.label} literal detected`,
        });
        matchedToken = true;
      }
    }
    if (matchedToken) continue;

    for (const match of lineText.matchAll(SECRET_PROPERTY_LITERAL_PATTERN)) {
      const maybeKey = Option.orElse(Option.fromUndefinedOr(match[1]), () => Option.fromUndefinedOr(match[2]));
      const maybeValue = Option.fromUndefinedOr(match[4]);
      if (Option.isSome(maybeKey) && Option.isSome(maybeValue)) {
        const key = maybeKey.value;
        const value = maybeValue.value;
        if (SECRET_KEY_PATTERN.test(key) && isLikelyPlaintextSecretValue(value)) {
          findings.push({
            filePath,
            line: lineNumber,
            key,
            reason: `Property "${key}" appears to hold a hardcoded plaintext secret literal`,
          });
        }
      }
    }

    for (const match of lineText.matchAll(SECRET_ASSIGNMENT_LITERAL_PATTERN)) {
      const maybeKey = Option.fromUndefinedOr(match[1]);
      const maybeValue = Option.fromUndefinedOr(match[3]);
      if (Option.isSome(maybeKey) && Option.isSome(maybeValue)) {
        const key = maybeKey.value;
        const value = maybeValue.value;
        if (SECRET_KEY_PATTERN.test(key) && isLikelyPlaintextSecretValue(value)) {
          findings.push({
            filePath,
            line: lineNumber,
            key,
            reason: `Variable "${key}" appears to hold a hardcoded plaintext secret literal`,
          });
        }
      }
    }
  }

  return findings;
}

/** Audits a list of files on disk (`alchemy.run.ts` and `src/workers/*.ts`) for hardcoded plaintext secrets. */
export function auditBackendSecrets(
  files: ReadonlyArray<{
    readonly relativePath: string;
    readonly absolutePath: string;
  }>,
): Effect.Effect<ReadonlyArray<PlaintextSecretFinding>, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const allFindings: Array<PlaintextSecretFinding> = [];
    for (const file of files) {
      const text = yield* pipe(
        fs.readFileString(file.absolutePath),
        Effect.mapError((e) => `Cannot read ${file.relativePath} for secret audit: ${e.message}`),
      );
      allFindings.push(...findPlaintextSecretsInSource(file.relativePath, text));
    }
    return allFindings;
  });
}

/** Formats plaintext secret findings into an actionable error message pointing developers at `Config.redacted(...)` / Alchemy `Secrets`. */
export function formatPlaintextSecretFindings(findings: ReadonlyArray<PlaintextSecretFinding>): string {
  const details = findings.map((finding) => `  - ${finding.filePath}:${finding.line} (${finding.key}): ${finding.reason}`).join("\n");
  return (
    `Plaintext secret(s) detected in Cloudflare backend source files:\n${details}\n` +
    "Never hardcode secrets in alchemy.run.ts or src/workers/*.ts. Load them via Effect `Config.redacted(...)` or Alchemy `Secrets`."
  );
}
