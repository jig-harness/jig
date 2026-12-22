/** A cancelled credential resolution never yields a value, whatever the command prints or exits with. */
import { expect, it } from "bun:test";
import { openSecretScope, redactExact } from "../credentials.ts";
import { resolveCredential } from "../../../packages/harness/src/shared/machine-file/provider-credential.ts";

const settings = (script: string) => ({
  credentialCommand: [process.execPath, "-e", script],
  credentialTimeoutMs: 20_000,
  credentialEnv: [],
  providerHosts: {},
});

it("refuses a value printed by a command that traps the cancellation and exits 0", async () => {
  const release = openSecretScope("credential-cancel-test");
  const controller = new AbortController();
  const resolving = resolveCredential(
    settings(
      // The value is printed before the cancellation, so no platform needs a
      // gentle signal to deliver it; the handler also exits 0 where one exists.
      "process.stdout.write('sk-valid-looking-value'); process.stderr.write('sk-cancelled-stderr-value'); process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);",
    ),
    "op://vault/item/field",
    process.env,
    undefined,
    controller.signal,
  );
  setTimeout(() => controller.abort(), 1000);
  const outcome = await resolving;
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.failure.reason).toContain("cancelled");
  // What it printed is still learned, so a later record masks it.
  try {
    expect(redactExact("[sk-valid-looking-value]", "<r>")).toBe("[<r>]");
    expect(redactExact("[sk-cancelled-stderr-value]", "<r>")).toBe("[<r>]");
  } finally {
    release();
  }
});
