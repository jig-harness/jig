import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnKilled } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import { hostPartition } from "../../packages/hub/src/storage/index.ts";
import { openLocalRecoveryAnchor } from "../packages/recovery-log/local-anchor.ts";
import { accepted, instance, unchanged } from "./hub-storage-fixture.ts";
import {
  expectPartitions,
  opened,
  partitionCases,
  type PartitionLog,
  provisionedHub,
} from "./hub-storage-partition-cases.ts";

function localLog() {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-partitions-"));
  const path = join(dir, "anchor.sqlite");
  const anchor = openLocalRecoveryAnchor(path, {
    instanceId: instance.instanceId,
    partitions: ["directory", "work"],
  });
  const store: PartitionLog = {
    log: anchor,
    coordinator: anchor,
    async insertHead(instanceId, partition) {
      using db = new Database(path);
      db.run("INSERT OR IGNORE INTO coordinator VALUES (?,1,0)", [instanceId]);
      db.run("INSERT INTO anchor_head VALUES (?,?,0,?)", [
        instanceId,
        partition,
        EMPTY_RECOVERY_CHECKPOINT.digest,
      ]);
    },
  };
  return {
    dir,
    path,
    store,
    [Symbol.dispose]() {
      anchor[Symbol.dispose]();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

for (const [name, run] of Object.entries(partitionCases))
  test(name, async () => {
    using f = localLog();
    await run(f.dir, f.store);
  });

test("a process killed at any write of the step leaves a Hub that starts and can repeat it", async () => {
  using f = localLog();
  const config = provisionedHub(f.dir);
  const moduleUrl = (relative: string) =>
    new URL(relative, import.meta.url).href;
  const script = `
    import { recoverHubStorage } from ${JSON.stringify(moduleUrl("../../packages/hub/src/storage/index.ts"))};
    import { openLocalRecoveryAnchor } from ${JSON.stringify(moduleUrl("../packages/recovery-log/local-anchor.ts"))};
    const { config, path, phase, partition } = JSON.parse(process.argv.at(-1));
    const stop = () => process.kill(process.pid, "SIGKILL");
    const anchor = openLocalRecoveryAnchor(path);
    const log = { ...anchor, async addPartition(...input) {
      if (phase === "before-log") stop();
      const added = await anchor.addPartition(...input);
      if (phase === "after-log") stop();
      return added;
    } };
    const fence = await anchor.readCoordinator(config.instance.instanceId);
    const hub = await recoverHubStorage(config, { log, coordinator: anchor, expectedFence: fence.value, reason: "reconcile" });
    const result = await hub.value.addPartition(partition);
    if (result.changed) stop();
    throw new Error(JSON.stringify(result));
  `;
  const partitions: string[] = [];
  for (const [phase, repeated] of [
    ["before-log", accepted],
    ["after-log", unchanged],
    ["after-commit", unchanged],
  ] as const) {
    const partition = hostPartition(phase);
    partitions.push(partition);
    const killed = Bun.spawnSync({
      cmd: [
        process.execPath,
        "--no-env-file",
        "-e",
        script,
        JSON.stringify({ config, path: f.path, phase, partition }),
      ],
      cwd: f.dir,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    expectSpawnKilled(
      {
        exitCode: killed.signalCode === "SIGKILL" ? null : killed.exitCode,
        stdout: killed.stdout,
        stderr: killed.stderr,
      },
      phase,
    );
    using hub = await opened(config, f.store);
    expect(await hub.addPartition(partition)).toEqual(repeated);
    await expectPartitions(config, f.store, partitions);
  }
}, 30_000);
