import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { findPlaintextSecretsInSource, formatPlaintextSecretFindings } from "./secrets-audit";

describe("plaintext secret auditing", () => {
  test("allows Config.redacted, non-secret strings, and comments", () => {
    const safeSource = `
      import { Config } from "effect";
      // API_TOKEN: "not-evaluated-in-comment-12345678"
      export const env = {
        SERVICE_NAME: "jive-edge-api",
        API_TOKEN: Config.redacted("API_TOKEN"),
        JWT_SECRET: Config.redacted("JWT_SECRET"),
      };
    `;
    expect(findPlaintextSecretsInSource("alchemy.run.ts", safeSource)).toEqual([]);
  });

  test("flags hardcoded secret-named properties and variables", () => {
    const leakySource = `
      const JWT_SECRET = "super-secret-signing-value";
      export const env = {
        STRIPE_API_KEY: "my-hardcoded-key-value",
        PUBLIC_LABEL: "hello-world",
      };
    `;
    const findings = findPlaintextSecretsInSource("src/workers/api.ts", leakySource);
    expect(findings).toHaveLength(2);
    expect(findings.map((finding) => finding.key)).toEqual(["JWT_SECRET", "STRIPE_API_KEY"]);
    const formatted = formatPlaintextSecretFindings(findings);
    expect(formatted).toContain("src/workers/api.ts:2");
    expect(formatted).toContain("Config.redacted");
  });

  test("flags high-confidence provider secret token patterns regardless of variable name", () => {
    const fakeAwsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const fakeGithubPat = ["ghp_", "1234567890abcdefghij1234567890"].join("");
    const fakePem = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");

    const awsFindings = findPlaintextSecretsInSource("alchemy.run.ts", `const value = "${fakeAwsKey}";\n`);
    expect(awsFindings).toHaveLength(1);
    const maybeAws = Option.fromUndefinedOr(awsFindings[0]);
    expect(Option.isSome(maybeAws)).toBe(true);
    if (Option.isSome(maybeAws)) {
      expect(maybeAws.value.key).toBe("AWS access key ID");
    }

    const ghFindings = findPlaintextSecretsInSource("src/workers/api.ts", `const pat = "${fakeGithubPat}";\n`);
    expect(ghFindings).toHaveLength(1);

    const pemFindings = findPlaintextSecretsInSource("src/workers/api.ts", `const cert = "${fakePem}";\n`);
    expect(pemFindings).toHaveLength(1);
  });
});
