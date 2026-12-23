/** A cancelled credential resolution never yields a value, whatever the command prints or exits with. */
import { expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSecretScope, redactExact } from "../credentials.ts";
import { resolveCredential } from "../../../packages/harness/src/shared/machine-file/provider-credential.ts";

const settings = (script: string) => ({
  credentialCommand: [process.execPath, "-e", script],
  credentialTimeoutMs: 20_000,
  credentialEnv: [],
  providerHosts: {},
});

/** Wait until the child has written `path`, so cancellation follows its setup. */
async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline)
      throw new Error(`timed out waiting for the child to write ${path}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

it("reports a cancelled command's output over the learning limit as the flood refusal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-credential-cancel-flood-"));
  const ready = join(dir, "ready");
  const release = openSecretScope("credential-cancel-flood-test");
  const controller = new AbortController();
  try {
    const resolving = resolveCredential(
      settings(
        // More distinct maskable values than one command may teach the
        // process, written before the child announces readiness.
        `const fs = require('node:fs');
for (let i = 0; i < 300; i++)
  fs.writeSync(1, 'value-' + i + '-aaaaaaaa\\n');
process.on('SIGTERM', () => process.exit(0));
fs.writeFileSync(${JSON.stringify(ready)}, '');
setInterval(() => {}, 1000);`,
      ),
      "op://vault/item/field",
      process.env,
      undefined,
      controller.signal,
    );
    await waitForFile(ready, 10_000);
    controller.abort();
    const outcome = await resolving;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok)
      expect(outcome.failure.reason).toContain("more than 256 distinct values");
  } finally {
    release();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("refuses a value printed by a command that traps the cancellation and exits 0", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-credential-cancel-"));
  const ready = join(dir, "ready");
  const handled = join(dir, "handled");
  const release = openSecretScope("credential-cancel-test");
  const controller = new AbortController();
  try {
    const resolving = resolveCredential(
      settings(
        // The values are printed and the SIGTERM handler is installed before
        // the child announces readiness, so the parent's abort arrives only
        // after both. The handler records that it ran and exits 0 where the
        // platform delivers SIGTERM; Windows cancels by terminating the
        // child tree instead.
        `const fs = require('node:fs');
process.stdout.write('sk-valid-looking-value');
process.stderr.write('sk-cancelled-stderr-value');
process.on('SIGTERM', () => {
  fs.writeFileSync(${JSON.stringify(handled)}, '');
  process.exit(0);
});
fs.writeFileSync(${JSON.stringify(ready)}, '');
setInterval(() => {}, 1000);`,
      ),
      "op://vault/item/field",
      process.env,
      undefined,
      controller.signal,
    );
    await waitForFile(ready, 10_000);
    controller.abort();
    const outcome = await resolving;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure.reason).toContain("cancelled");
    // On POSIX the child handles the cancellation and exits 0; on Windows it
    // is terminated, so the handler never runs.
    expect(existsSync(handled)).toBe(process.platform !== "win32");
    // What it printed is still learned, so a later record masks it.
    try {
      expect(redactExact("[sk-valid-looking-value]", "<r>")).toBe("[<r>]");
      expect(redactExact("[sk-cancelled-stderr-value]", "<r>")).toBe("[<r>]");
    } finally {
      release();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
