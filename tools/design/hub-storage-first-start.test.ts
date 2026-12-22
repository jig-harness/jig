import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLocalRecoveryAnchor } from "../packages/recovery-log/local-anchor.ts";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";

test("a new Hub holds admissions for six minutes from its first start, across a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-first-start-"));
  try {
    const config = {
      databasePath: join(dir, "hub.sqlite"),
      instance: {
        instanceId: "hub",
        generation: 1,
        manifestDigest: "a".repeat(64),
      },
    };
    provision(config);
    const anchor = openLocalRecoveryAnchor(join(dir, "anchor"), {
      instanceId: "hub",
      partitions: ["directory", "work"],
    });
    let nowMs = 1_800_000_000_000;
    const start = async () => {
      const fence = await anchor.readCoordinator("hub");
      assert(fence.ok);
      const recovered = await recoverHubStorage(config, {
        log: anchor,
        coordinator: anchor,
        expectedFence: fence.value,
        reason: "reconcile",
        now: () => nowMs,
      });
      assert(recovered.ok);
      return recovered.value;
    };
    // Provisioning long ago does not count: the first start does.
    nowMs += 3_600_000;
    const held = { active: true, endsAtMs: nowMs + 360_000 };
    {
      using hub = await start();
      expect(hub.quarantine()).toEqual(held);
    }
    nowMs += 200_000;
    using hub = await start();
    expect(hub.quarantine()).toEqual(held);
    nowMs = held.endsAtMs - 1;
    expect(hub.quarantine()).toEqual(held);
    nowMs = held.endsAtMs;
    expect(hub.quarantine()).toEqual({ active: false, endsAtMs: null });
    // A later start adds no second hold.
    using later = await start();
    expect(later.quarantine()).toEqual({ active: false, endsAtMs: null });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
