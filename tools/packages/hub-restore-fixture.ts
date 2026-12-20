// One life of a Hub in its own process: recover, take the given steps and stop
// or be killed. Each life prints what it found, or the code that refused it.
import { join } from "node:path";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { Refusal } from "../../packages/hub/src/program/failure.ts";
import { recoverAuthority } from "../../packages/hub/src/program/recovery.ts";
import {
  admitCopy,
  writeBackup,
} from "../../packages/hub/src/storage/backup.ts";
import { grant } from "../design/hub-storage-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { openLocalRecoveryAnchor } from "./recovery-log/local-anchor.ts";

export type Step = "decide" | "partition" | "backup" | "kill";

const repository = "repo:octo-org/one";

export function hubFiles(dir: string) {
  return {
    anchor: join(dir, "anchor.sqlite"),
    backup: join(dir, "backup.sqlite"),
    storage: {
      databasePath: join(dir, "hub.sqlite"),
      instance: {
        instanceId: "hub",
        generation: 1,
        manifestDigest: "a".repeat(64),
      },
    },
  };
}

async function live(
  dir: string,
  reason: "reconcile" | "restore",
  steps: readonly Step[],
) {
  const { anchor, backup, storage } = hubFiles(dir);
  using port = openLocalRecoveryAnchor(anchor, {
    partitions: ["directory", "work"],
  });
  if (reason === "restore") admitCopy(storage);
  const { authority, recovery } = await recoverAuthority(
    { log: port, coordinator: port },
    storage,
    createSystemClock(),
    reason,
  );
  using hub = authority;
  console.log(
    JSON.stringify({
      epoch: hub.fence.recoveryEpoch,
      quarantined:
        (recovery.quarantineEndsAtMs ?? 0) >
        Temporal.Now.instant().epochMilliseconds + 300_000,
      decisions: hub.partitionHead("directory")?.sequence,
      // Left out of the JSON while the partition does not exist.
      added: hub.partitionHead(repository)?.sequence,
    }),
  );
  for (const step of steps) {
    if (step === "kill") process.kill(process.pid, "SIGKILL");
    else if (step === "backup") writeBackup(storage, backup);
    else {
      const decided =
        step === "partition"
          ? await hub.addPartition(repository)
          : await hub.recordDirectoryGrant({
              ...grant,
              subject: crypto.randomUUID(),
              destinations: ["work"],
            });
      if (!decided.ok) throw new HubFixtureError(decided.code);
    }
  }
}

if (import.meta.main) {
  const [dir, reason, ...steps] = process.argv.slice(2);
  if (!dir || (reason !== "reconcile" && reason !== "restore"))
    throw new HubFixtureError("Expected a directory and a reason");
  try {
    await live(dir, reason, steps as Step[]);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.log(JSON.stringify({ refused: error.code }));
  }
}
