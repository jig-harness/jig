import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryResult,
} from "../recovery-log/port.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../recovery-log/postgres.ts";
import type { HubStartupEvidence } from "../server/types.ts";
import type { ListenerStorageConfig } from "../storage/connection.ts";
import {
  openHubStorage,
  recoverHubStorage,
  type RecoveredHubStorage,
} from "../storage/index.ts";
import type { HubClock } from "../core/clock.ts";

import type { BoundedLogger } from "../core/logger.ts";
import { Refusal, checked, primary } from "./failure.ts";
import { failureFields } from "./failure-fields.ts";
function verified<T>(
  result: RecoveryResult<T> | { ok: false; code: string },
): T {
  if (result.ok) return result.value as T;
  throw new Refusal(
    result.code === "unavailable" ? "recovery-unavailable" : "recovery-unsafe",
    result,
  );
}

/** Fence the independent log, replay what this database missed, and only then
 * hand out the recovered authority. A database that is ahead of, behind or
 * different from the anchor never reaches the listeners. */
export async function connectRecovery(
  url: string,
  readOperatorUrl: () => string,
  storage: ListenerStorageConfig,
  clock: HubClock,
  logger: BoundedLogger,
) {
  const { instanceId } = storage.instance;
  const options = {
    onDiagnostic: ({ kind }: { kind: "deadline" | "database-error" }) =>
      logger.log({ level: "error", event: "hub.recovery", fields: { kind } }),
  };
  const log = checked("recovery-unavailable", () =>
    openPostgresRecoveryLog(url, options),
  );
  let recovered: RecoveredHubStorage | undefined;
  try {
    const coordinator = checked("recovery-unavailable", () =>
      openPostgresRecoveryCoordinator(readOperatorUrl(), options),
    );
    await using _closeCoordinator = {
      [Symbol.asyncDispose]: () => coordinator.close(),
    };
    const current = await coordinator.readCoordinator(instanceId);
    // Recovery has not started, so no recovery callback reports this one.
    if (!current.ok)
      logger.log({
        level: "error",
        event: "hub.recovery-failure",
        fields: failureFields(current.code),
      });
    const expectedFence = verified(current);
    recovered = verified(
      await recoverHubStorage(storage, {
        log,
        coordinator,
        expectedFence,
        reason: "reconcile",
        now: clock.wallMs,
        onFailure: (error, context) =>
          logger.log({
            level: "error",
            event: "hub.recovery-failure",
            fields: failureFields(error, context),
          }),
      }),
    );
    const { fence } = recovered;
    const { schemaVersion, quarantineEndsAtMs, partitions } = checked(
      "storage-unavailable",
      () => {
        using reader = openHubStorage(storage);
        return reader.startupSnapshot();
      },
    );
    let evidence: HubStartupEvidence["recovery"] | undefined;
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
      // Replay already read and verified each partition's independent head.
      const head = recovered.anchorHeads.get(p);
      if (!head) throw new Refusal("recovery-unsafe");
      if (head.seq !== local.seq || head.digest !== local.digest)
        throw new Refusal("recovery-unsafe");
      // The listener contract carries one checkpoint. Pin directory only
      // after requiring that every partition agrees with its independent head.
      if (p === "directory")
        evidence = {
          local,
          anchor: head,
          recoveryEpoch: fence.recoveryEpoch,
          quarantineEndsAtMs,
          quarantineActive: quarantineEndsAtMs > clock.wallMs(),
        };
    }
    if (!evidence || !partitions.some(({ p }) => p === "work"))
      throw new Refusal("recovery-unsafe");
    const authority = recovered;
    return {
      schemaVersion,
      recovery: evidence,
      authority,
      async [Symbol.asyncDispose]() {
        authority[Symbol.dispose]();
        await log.close();
      },
    };
  } catch (error) {
    recovered?.[Symbol.dispose]();
    await using _closeLog = { [Symbol.asyncDispose]: () => log.close() };
    if (primary(error) instanceof Refusal) throw error;
    throw new Refusal("recovery-unavailable", error);
  }
}
