// One life of a Hub in its own process: recover, take the given steps and stop
// or be killed. Each life prints what it found, or the code that refused it.
import { copyFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { Refusal } from "../../packages/hub/src/program/failure.ts";
import {
  recoverAuthority,
  rehearseRestore,
} from "../../packages/hub/src/program/recovery.ts";
import { RecoveryLogFault } from "../../packages/hub/src/recovery-log/sqlite.ts";
import { writeBackup } from "../../packages/hub/src/storage/backup.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { grant } from "../design/hub-storage-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { openLocalRecoveryAnchor } from "./recovery-log/local-anchor.ts";

export type Step =
  | "decide"
  | "partition"
  | "fill"
  | "nonce"
  | "nonces"
  | "hammer"
  | "copy"
  | "backup"
  | "kill";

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

async function recordNonce(hub: RecoveredHubStorage) {
  const recorded = await hub.recordNonce({
    credentialId: "credential",
    nonce: crypto.randomUUID(),
    retainUntilAtMs: Temporal.Now.instant().epochMilliseconds + 600_000,
  });
  if (recorded !== "recorded") throw new HubFixtureError(recorded);
}

/** Record request nonces until a commit moves the log into the database. */
async function fillLog(databasePath: string, hub: RecoveredHubStorage) {
  const changed = () => statSync(databasePath, { bigint: true }).ctimeNs;
  const before = changed();
  for (let count = 0; changed() === before; count += 1) {
    if (count === 5000) throw new HubFixtureError("The log is never folded");
    await recordNonce(hub);
  }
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
  const ports = { log: port, coordinator: port };
  const { authority, recovery } = await recoverAuthority(
    ports,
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
  const decide = async (decided: Promise<{ ok: boolean; code?: string }>) => {
    const { ok, code } = await decided;
    if (!ok) throw new HubFixtureError(code ?? "refused");
  };
  const actions: Record<Step, () => unknown> = {
    kill: () => process.kill(process.pid, "SIGKILL"),
    backup: () =>
      writeBackup(storage, backup, (copy) => rehearseRestore(ports, copy)),
    copy() {
      for (const suffix of ["", "-wal"])
        copyFileSync(storage.databasePath + suffix, backup + suffix);
    },
    nonce: () => recordNonce(hub),
    nonces: () => fillLog(storage.databasePath, hub),
    async hammer() {
      for (;;) await recordNonce(hub);
    },
    partition: () => decide(hub.addPartition(repository)),
    async fill() {
      await decide(hub.addPartition(repository));
      const subject = "filled";
      const destinations = ["work", repository];
      await decide(
        hub.recordDirectoryGrant({ ...grant, subject, destinations }),
      );
      await decide(hub.propagateGrant(subject));
    },
    decide: () =>
      decide(
        hub.recordDirectoryGrant({
          ...grant,
          subject: crypto.randomUUID(),
          destinations: ["work"],
        }),
      ),
  };
  for (const step of steps) await actions[step]();
  await hub.stop();
}

if (import.meta.main) {
  const [dir, reason, ...steps] = process.argv.slice(2);
  if (!dir || (reason !== "reconcile" && reason !== "restore"))
    throw new HubFixtureError("Expected a directory and a reason");
  try {
    await live(dir, reason, steps as Step[]);
  } catch (error) {
    if (!(error instanceof Refusal || error instanceof RecoveryLogFault))
      throw error;
    console.log(JSON.stringify({ refused: error.code }));
  }
}
