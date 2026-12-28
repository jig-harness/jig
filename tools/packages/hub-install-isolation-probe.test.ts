// Scope: unit tests for the armed isolation probe's synchronization.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armDirectProbe } from "./hub-install-isolation-probe.ts";

test("armDirectProbe pauses before access attempts, verifies denial on release, and cleans up on cancel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-armed-probe-"));
  try {
    const missingDir = join(dir, "absent");
    const targets = {
      secrets: [
        join(missingDir, "signing.key"),
        join(missingDir, "front.secret"),
        join(missingDir, "webhook.secret"),
      ],
      feedSocket: join(missingDir, "feed.sock"),
      frontSocket: join(missingDir, "front.sock"),
    };

    const armed = await armDirectProbe(targets, { kind: "self" });
    await armed.release("missing-dir");

    // Non-vacuity: arm BEFORE creating a readable secret; releasing AFTER
    // creation must observe the new file and fail as a breach, proving no
    // access attempt occurred before release().
    const delayed = await armDirectProbe(targets, { kind: "self" });
    mkdirSync(missingDir, { mode: 0o700 });
    writeFileSync(targets.secrets[0] ?? "", "exposed");
    await expect(delayed.release("post-arm-breach")).rejects.toThrow();

    const canceled = await armDirectProbe(targets, { kind: "self" });
    await canceled.cancel();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
