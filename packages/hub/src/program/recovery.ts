import {
  EMPTY_RECOVERY_CHECKPOINT,
  type HostedRecoveryLog,
  type RecoveryCoordinatorPort,
  type RecoveryResult,
} from "../recovery-log/port.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../recovery-log/postgres.ts";
import type { HubStartupEvidence } from "../server/types.ts";
import type { HubClock } from "../core/clock.ts";
import type { ListenerStorageConfig } from "../storage/connection.ts";
import {
  type HubRecoveryOptions,
  openHubStorage,
  recoverHubStorage,
  type RecoveredHubStorage,
  rehearseRecovery,
} from "../storage/index.ts";
import { sameDatabase } from "../storage/origin.ts";
import { diagnose } from "../storage/recover.ts";
import { Refusal, checked, primary } from "./failure.ts";

type Reason = HubRecoveryOptions["reason"];

export interface RecoveryPorts {
  readonly log: HostedRecoveryLog;
  readonly coordinator: RecoveryCoordinatorPort;
  /** Receives the cause of a refusal or pause, also one from the rehearsal. */
  readonly onFailure?: HubRecoveryOptions["onFailure"];
}

function verified<T>(
  result: RecoveryResult<T> | { ok: false; code: string },
): T {
  if (result.ok) return result.value as T;
  if (result.code === "restore-required") throw Refusal.restore(result);
  throw new Refusal(
    result.code === "unavailable" ? "recovery-unavailable" : "recovery-unsafe",
    result,
  );
}

/** Check that each partition agrees with its independent head. The listener
 * contract carries one checkpoint, so pin directory. */
async function startupEvidence(
  log: HostedRecoveryLog,
  { fence }: RecoveredHubStorage,
  storage: ListenerStorageConfig,
) {
  const { schemaVersion, quarantineEndsAtMs, partitions } = checked(
    "storage-unavailable",
    () => {
      using reader = openHubStorage(storage);
      return reader.startupSnapshot();
    },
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
    if (p === "directory")
      recovery = {
        local,
        anchor: head,
        recoveryEpoch: fence.recoveryEpoch,
        quarantineEndsAtMs,
      };
  }
  if (!recovery || !partitions.some(({ p }) => p === "work"))
    throw new Refusal("recovery-unsafe");
  return { schemaVersion, recovery };
}

/** Check where the database came from and rehearse its recovery. Only then
 * fence the independent log, replay what this database missed and hand out the
 * recovered authority. A refusal before that stops no Hub that is serving. A
 * database that is ahead of, behind or different from the anchor never reaches
 * the listeners. */
export async function recoverAuthority(
  { log, coordinator, onFailure }: RecoveryPorts,
  storage: ListenerStorageConfig,
  clock: HubClock,
  reason: Reason,
) {
  /** Recovery has not started, so no recovery callback reports this one. */
  const reported = <T>(result: RecoveryResult<T>) => {
    if (!result.ok) diagnose(onFailure, result.code);
    return verified(result);
  };
  const { databasePath, instance } = storage;
  const expectedFence = reported(
    await coordinator.readCoordinator(instance.instanceId),
  );
  if (reason === "reconcile") {
    const recorded = reported(await coordinator.readRun(instance.instanceId));
    if (
      !checked("storage-unavailable", () =>
        sameDatabase(databasePath, recorded),
      )
    )
      throw Refusal.restore();
  }
  const options = {
    log,
    coordinator,
    expectedFence,
    reason,
    now: clock.wallMs,
    ...(onFailure ? { onFailure } : {}),
  };
  verified(await rehearseRecovery(storage, options));
  const authority = verified(await recoverHubStorage(storage, options));
  try {
    // Nothing is decided in this run before the log knows of it.
    reported(await log.recordRun(authority.fence, null));
    return {
      authority,
      ...(await startupEvidence(log, authority, storage)),
    };
  } catch (error) {
    authority[Symbol.dispose]();
    throw error;
  }
}

/** Recover through the PostgreSQL log. The operator connection closes before
 * this returns, the writer connection with the returned authority. */
export async function connectRecovery(
  url: string,
  readOperatorUrl: () => string,
  storage: ListenerStorageConfig,
  clock: HubClock,
  report: (kind: "deadline" | "database-error") => void,
  reason: Reason = "reconcile",
) {
  const options = {
    onDiagnostic: ({ kind }: { kind: "deadline" | "database-error" }) =>
      report(kind),
  };
  const log = checked("recovery-unavailable", () =>
    openPostgresRecoveryLog(url, options),
  );
  try {
    const coordinator = checked("recovery-unavailable", () =>
      openPostgresRecoveryCoordinator(readOperatorUrl(), options),
    );
    await using _closeCoordinator = {
      [Symbol.asyncDispose]: () => coordinator.close(),
    };
    const recovered = await recoverAuthority(
      { log, coordinator },
      storage,
      clock,
      reason,
    );
    return {
      ...recovered,
      async [Symbol.asyncDispose]() {
        await recovered.authority.stop();
        await log.close();
      },
    };
  } catch (error) {
    await using _closeLog = { [Symbol.asyncDispose]: () => log.close() };
    if (primary(error) instanceof Refusal) throw error;
    throw new Refusal("recovery-unavailable", error);
  }
}
