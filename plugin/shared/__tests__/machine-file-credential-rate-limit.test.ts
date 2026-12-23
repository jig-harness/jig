/** A failed credential command is rate limited only when a diagnostic line reports an unnegated rate-limit signal. */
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
  "not rate-limited: authentication failed",
  "not currently rate limited: authentication failed",
  "not actively rate limited: authentication failed",
  "not temporarily being rate limited: authentication failed",
  "no longer rate limited: invalid token",
  "not at the moment rate limited: bad credentials",
  "isn't actively rate limited: invalid token",
  "non-rate-limited error: bad token",
  "not-rate-limited: bad credentials",
  "not-currently-rate-limited: bad credentials",
  "has not yet exceeded the rate limit: invalid token",
  "did not hit the rate limit: authentication failed",
  "error was not due to too many requests: invalid token",
  "neither rate limited nor too many requests: bad credentials",
  "rate limit was not exceeded: authentication failed",
  "not currently rate limited; not too many requests",
])("classifies %j as a command failure, not a rate limit", async (message) => {
  const outcome = await resolveWithStderr(message);
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) {
    expect(outcome.failure.code).toBe("credential-command");
    expect(outcome.failure.reason).not.toContain("reported a rate limit");
  }
});

it.each([
  "rate limited; retry later",
  "HTTP status 429",
  "too many requests",
  "not currently rate limited by the vault; HTTP status 429 from the upstream service",
  "not actively rate limited by vault, too many requests from proxy",
  "rate limit was not exceeded on cache; rate limited by upstream",
  "HTTP status 429 from upstream; not currently rate limited by the vault",
  "not only rate limited, also unauthorized",
  "not merely rate limited; token expired",
  "not just rate limited: retry later",
  "could not fetch secret because of too many requests",
  "do not retry while rate limited",
])("classifies %j as a rate limit", async (message) => {
  const outcome = await resolveWithStderr(message);
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) {
    expect(outcome.failure.code).toBe("credential-rate-limited");
    expect(outcome.failure.reason).toContain("reported a rate limit");
  }
});
