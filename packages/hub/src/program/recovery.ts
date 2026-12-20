import {
  EMPTY_RECOVERY_CHECKPOINT,
  type HostedRecoveryLog,
  type RecoveryCoordinatorPort,
  type RecoveryDatabase,
  type RecoveryOriginPort,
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
import { databaseFile, untouched } from "../storage/origin.ts";
import { storedPosition } from "../storage/program.ts";
import { Refusal, checked, primary } from "./failure.ts";

type Reason = HubRecoveryOptions["reason"];

export interface RecoveryPorts {
  readonly log: HostedRecoveryLog;
  readonly coordinator: RecoveryCoordinatorPort & RecoveryOriginPort;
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

/** Whether this is the file the last start opened, and only that Hub wrote to
 * it since. The committed fence catches a file that went back in time with its
 * whole volume. A database that never served has no record to compare. */
function knownOrigin(
  databasePath: string,
  recorded: RecoveryDatabase | undefined,
): boolean {
  if (recorded) {
    // Compare the files before opening them: the log may not belong here.
    if (
      !untouched(databasePath) ||
      recorded.file !== databaseFile(databasePath)
    )
      return false;
    const position = storedPosition(databasePath);
    return Boolean(
      position && position.fence >= recorded.coordinatorFenceToken,
    );
  }
  const position = storedPosition(databasePath);
  return !position || (position.serial === 0 && position.epoch === 0);
}

/** Check that each partition agrees with its independent head. The listener
 * contract carries one checkpoint, so pin directory. */
async function startupEvidence(
  log: HostedRecoveryLog,
  { fence }: RecoveredHubStorage,
  storage: ListenerStorageConfig,
  clock: HubClock,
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
        quarantineActive: quarantineEndsAtMs > clock.wallMs(),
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
  { log, coordinator }: RecoveryPorts,
  storage: ListenerStorageConfig,
  clock: HubClock,
  reason: Reason,
) {
  const { databasePath, instance } = storage;
  const expectedFence = verified(
    await coordinator.readCoordinator(instance.instanceId),
  );
  if (reason === "reconcile") {
    const recorded = verified(
      await coordinator.readDatabase(instance.instanceId),
    );
    if (
      !checked("storage-unavailable", () => knownOrigin(databasePath, recorded))
    )
      throw Refusal.restore();
  }
  const options = {
    log,
    coordinator,
    expectedFence,
    reason,
    now: clock.wallMs,
  };
  verified(await rehearseRecovery(storage, options));
  const authority = verified(await recoverHubStorage(storage, options));
  try {
    verified(
      await coordinator.recordDatabase(
        authority.fence,
        checked("storage-unavailable", () => databaseFile(databasePath)),
      ),
    );
    return {
      authority,
      ...(await startupEvidence(log, authority, storage, clock)),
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
        recovered.authority[Symbol.dispose]();
        await log.close();
      },
    };
  } catch (error) {
    await using _closeLog = { [Symbol.asyncDispose]: () => log.close() };
    if (primary(error) instanceof Refusal) throw error;
    throw new Refusal("recovery-unavailable", error);
  }
}
