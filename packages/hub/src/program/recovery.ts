import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryResult,
} from "../recovery-log/port.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../recovery-log/postgres.ts";
import type { HubStartupEvidence } from "../server/types.ts";
import type { HubStorage } from "../storage/index.ts";
import type { HubClock } from "../core/clock.ts";

class RecoveryUnavailable extends Error {}
export class UnsafeRecovery extends Error {}
function checked<T>(result: RecoveryResult<T>) {
  if (result.ok) return result.value;
  if (result.code === "unavailable") throw new RecoveryUnavailable();
  throw new UnsafeRecovery();
}

/** The writer can read the fence, never advance it. Refuse any divergence
 * until the recovery coordinator can replay it before serving. */
export async function connectRecovery(
  url: string,
  instanceId: string,
  storage: HubStorage,
  clock: HubClock,
) {
  const log = openPostgresRecoveryLog(url);
  try {
    const reader = openPostgresRecoveryCoordinator(url);
    try {
      const fence = checked(await reader.readCoordinator(instanceId));
      const { schemaVersion, quarantineEndsAtMs, partitions } =
        storage.startupSnapshot();
      let recovery: HubStartupEvidence["recovery"] | undefined;
      for (const { p, applied_seq, entry_digest } of partitions) {
        const local = {
          seq: Number(applied_seq),
          digest: entry_digest ?? EMPTY_RECOVERY_CHECKPOINT.digest,
        };
        if (
          (local.seq === 0) !==
          (local.digest === EMPTY_RECOVERY_CHECKPOINT.digest)
        )
          throw new UnsafeRecovery();
        const { head } = checked(
          await log.readTail({ ...fence, partition: p, localHead: local }),
        );
        if (head.seq !== local.seq || head.digest !== local.digest)
          throw new UnsafeRecovery();
        // The listener contract carries one checkpoint. Pin directory only
        // after requiring that every partition agrees with its independent head.
        if (p === "directory")
          recovery = {
            local,
            anchor: head,
            recoveryEpoch: fence.recoveryEpoch,
            quarantineEndsAtMs,
            quarantineActive: quarantineEndsAtMs > clock.wallMs(),
          };
      }
      if (!recovery || !partitions.some(({ p }) => p === "work"))
        throw new UnsafeRecovery();
      return {
        schemaVersion,
        recovery,
        [Symbol.asyncDispose]: () => log.close(),
      };
    } finally {
      await reader.close();
    }
  } catch (error) {
    await log.close();
    throw error;
  }
}
