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

import type { BoundedLogger } from "../core/logger.ts";
import { Refusal, checked, primary } from "./failure.ts";
function verified<T>(result: RecoveryResult<T>) {
  if (result.ok) return result.value;
  throw new Refusal(
    result.code === "unavailable" ? "recovery-unavailable" : "recovery-unsafe",
    result,
  );
}

/** The writer can read the fence, never advance it. Refuse any divergence
 * until the recovery coordinator can replay it before serving. */
export async function connectRecovery(
  url: string,
  instanceId: string,
  storage: HubStorage,
  clock: HubClock,
  logger: BoundedLogger,
) {
  const options = {
    onDiagnostic: ({ kind }: { kind: "deadline" | "database-error" }) =>
      logger.log({ level: "error", event: "hub.recovery", fields: { kind } }),
  };
  const log = checked("recovery-unavailable", () =>
    openPostgresRecoveryLog(url, options),
  );
  try {
    const reader = openPostgresRecoveryCoordinator(url, options);
    await using _closeReader = { [Symbol.asyncDispose]: () => reader.close() };
    const fence = verified(await reader.readCoordinator(instanceId));
    const { schemaVersion, quarantineEndsAtMs, partitions } = checked(
      "storage-unavailable",
      () => storage.startupSnapshot(),
    );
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
        throw new Refusal("recovery-unsafe");
      const { head } = verified(
        await log.readTail({ ...fence, partition: p, localHead: local }),
      );
      if (head.seq !== local.seq || head.digest !== local.digest)
        throw new Refusal("recovery-unsafe");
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
      throw new Refusal("recovery-unsafe");
    return {
      schemaVersion,
      recovery,
      [Symbol.asyncDispose]: () => log.close(),
    };
  } catch (error) {
    await using _closeLog = { [Symbol.asyncDispose]: () => log.close() };
    if (primary(error) instanceof Refusal) throw error;
    throw new Refusal("recovery-unavailable", error);
  }
}
