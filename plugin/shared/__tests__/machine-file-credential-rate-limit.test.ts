/** A failed credential command is rate limited only by a diagnostic line that reports a rate limit without negating it. */
import { expect, it } from "bun:test";
import { openSecretScope } from "../credentials.ts";
import { resolveCredential } from "../../../packages/harness/src/shared/machine-file/provider-credential.ts";

async function resolveWithStderr(message: string) {
  const release = openSecretScope("credential-rate-limit-test");
  try {
    return await resolveCredential(
      {
        credentialCommand: [
          process.execPath,
          "-e",
          `process.stderr.write(${JSON.stringify(message)}); process.exit(1);`,
        ],
        credentialTimeoutMs: 20_000,
        credentialEnv: [],
        providerHosts: {},
      },
      "op://vault/item/field",
      process.env,
    );
  } finally {
    release();
  }
}

it.each([
  "not currently rate limited: authentication failed",
  "no longer rate limited: invalid token",
  "rate limit was not exceeded: authentication failed",
])("classifies %j as a command failure, not a rate limit", async (message) => {
  const outcome = await resolveWithStderr(message);
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) {
    expect(outcome.failure.code).toBe("credential-command");
    expect(outcome.failure.reason).not.toContain("reported a rate limit");
  }
});

it.each(["rate limited; retry later", "HTTP status 429", "too many requests"])(
  "classifies %j as a rate limit",
  async (message) => {
    const outcome = await resolveWithStderr(message);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.failure.code).toBe("credential-rate-limited");
      expect(outcome.failure.reason).toContain("reported a rate limit");
    }
  },
);
