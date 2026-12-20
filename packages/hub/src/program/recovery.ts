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
  /** Receives what stopped a recovery or its rehearsal, or paused the Hub. */
  readonly onFailure?: HubRecoveryOptions["onFailure"];
}

function verified<T>(
  result: RecoveryResult<T> | { ok: false; code: string },
): T {
  if (result.ok) return result.value as T;
  if (result.code === "restore-required") throw Refusal.restore(result);
  if (result.code === "unavailable")
    throw new Refusal("recovery-unavailable", result);
  // Another command opened the log meanwhile, so the database is not at fault.
  if (result.code === "stale-fence")
    throw new Refusal("recovery-unsafe", result, "another start was faster");
  throw Refusal.unsafe(result);
}

/** Check that each partition agrees with the independent head that the replay
 * verified. The listener contract carries one checkpoint, so pin directory. */
function startupEvidence(
  { fence, anchorHeads }: RecoveredHubStorage,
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
      throw Refusal.unsafe();
    const head = anchorHeads.get(p);
    if (!head || head.seq !== local.seq || head.digest !== local.digest)
      throw Refusal.unsafe();
    if (p === "directory")
      recovery = {
        local,
        anchor: head,
        recoveryEpoch: fence.recoveryEpoch,
        quarantineEndsAtMs,
      };
  }
  if (!recovery || !partitions.some(({ p }) => p === "work"))
    throw Refusal.unsafe();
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
    ) {
      diagnose(onFailure, "restore-required");
      throw Refusal.restore();
    }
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
      ...startupEvidence(authority, storage),
    };
  } catch (error) {
    authority[Symbol.dispose]();
    throw error;
  }
}

/** Refuse a database that `restore` could not open. This checks every entry of
 * the log, and changes neither the log nor the database. */
export async function rehearseRestore(
  { log, coordinator }: RecoveryPorts,
  storage: ListenerStorageConfig,
) {
  const expectedFence = verified(
    await coordinator.readCoordinator(storage.instance.instanceId),
  );
  verified(
    await rehearseRecovery(storage, {
      log,
      coordinator,
      expectedFence,
      reason: "restore",
    }),
  );
}

type Report = (kind: "deadline" | "database-error") => void;

const reporting = (report: Report) => ({
  onDiagnostic: ({ kind }: { kind: Parameters<Report>[0] }) => report(kind),
});

/** Rehearse a restore through the PostgreSQL log. */
export async function connectRehearsal(
  url: string,
  readOperatorUrl: () => string,
  storage: ListenerStorageConfig,
  report: Report,
) {
  const options = reporting(report);
  const log = checked("recovery-unavailable", () =>
    openPostgresRecoveryLog(url, options),
  );
  await using _closeLog = { [Symbol.asyncDispose]: () => log.close() };
  const coordinator = checked("recovery-unavailable", () =>
    openPostgresRecoveryCoordinator(readOperatorUrl(), options),
  );
  await using _closeCoordinator = {
    [Symbol.asyncDispose]: () => coordinator.close(),
  };
  await rehearseRestore({ log, coordinator }, storage);
}

/** Recover through the PostgreSQL log. The operator connection closes before
 * this returns, the writer connection with the returned authority. */
export async function connectRecovery(
  url: string,
  readOperatorUrl: () => string,
  storage: ListenerStorageConfig,
  clock: HubClock,
  report: Report,
  reason: Reason = "reconcile",
) {
  const options = reporting(report);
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
