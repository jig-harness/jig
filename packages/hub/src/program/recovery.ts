import {
  EMPTY_RECOVERY_CHECKPOINT,
  type HostedRecoveryLog,
  type RecoveryCoordinatorPort,
  type RecoveryFailureCode,
  type RecoveryResult,
} from "../recovery-log/port.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../recovery-log/postgres.ts";
import type { HubStartupEvidence } from "../server/types.ts";
import type { HubClock } from "../core/clock.ts";
import type { BoundedLogger } from "../core/logger.ts";
import type { ListenerStorageConfig } from "../storage/connection.ts";
import {
  type HubRecoveryOptions,
  openHubStorage,
  recoverHubStorage,
  type RecoveredHubStorage,
  rehearseRecovery,
} from "../storage/index.ts";
import { sameDatabase } from "../storage/origin.ts";
import { diagnose, type FailureContext } from "../storage/recover.ts";
import { failureFields } from "./failure-fields.ts";
import { Refusal, checked, primary } from "./failure.ts";

type Reason = HubRecoveryOptions["reason"];

export interface RecoveryPorts {
  readonly log: HostedRecoveryLog;
  readonly coordinator: RecoveryCoordinatorPort;
  /** Receives what stopped a recovery or its rehearsal, or paused the Hub. */
  readonly onFailure?: NonNullable<HubRecoveryOptions["onFailure"]>;
  /** Runs after the rehearsal. What it refuses has changed nothing. */
  readonly beforeFence?: () => Promise<void>;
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

type Partitions = ReturnType<
  ReturnType<typeof openHubStorage>["startupSnapshot"]
>["partitions"];

/** Every partition must agree with the independent head that replay verified.
 * The listener contract carries one checkpoint, so directory's is pinned only
 * after all of them agree. */
function pinEvidence(
  recovered: RecoveredHubStorage,
  partitions: Partitions,
  quarantineEndsAtMs: number,
  report: (code: RecoveryFailureCode, context: FailureContext) => void,
): HubStartupEvidence["recovery"] {
  const refused = (
    code: RecoveryFailureCode,
    partition: string,
    seq: number,
  ) => {
    report(code, { partition, seq });
    return Refusal.unsafe();
  };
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
      throw refused("checkpoint-mismatch", p, local.seq);
    const head = recovered.anchorHeads.get(p);
    if (!head || head.seq !== local.seq || head.digest !== local.digest)
      throw refused(
        head ? "checkpoint-mismatch" : "unknown-head",
        p,
        local.seq,
      );
    if (p === "directory")
      evidence = {
        local,
        anchor: head,
        recoveryEpoch: recovered.fence.recoveryEpoch,
        quarantineEndsAtMs,
      };
  }
  if (!evidence) throw refused("unknown-head", "directory", 0);
  if (!partitions.some(({ p }) => p === "work"))
    throw refused("unknown-head", "work", 0);
  return evidence;
}

/** Check where the database came from and rehearse its recovery. Only then
 * fence the independent log, replay what this database missed and hand out the
 * recovered authority. A refusal before that stops no Hub that is serving. A
 * database that is ahead of, behind or different from the anchor never reaches
 * the listeners. */
export async function recoverAuthority(
  { log, coordinator, onFailure, beforeFence }: RecoveryPorts,
  storage: ListenerStorageConfig,
  clock: HubClock,
  reason: Reason,
) {
  const report = (code: RecoveryFailureCode, context?: FailureContext) =>
    diagnose(onFailure, code, context);
  /** The recovery and its rehearsal report what stops them. Nothing else
   * reports a failed read before them, or a lost fence after them. */
  const reported = <T>(result: RecoveryResult<T>, context?: FailureContext) => {
    if (!result.ok) report(result.code, context);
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
      report("restore-required");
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
  await beforeFence?.();
  const authority = verified(await recoverHubStorage(storage, options));
  try {
    const {
      schemaVersion,
      quarantineEndsAtMs,
      authorityGeneration,
      partitions,
    } = checked("storage-unavailable", () => {
      using reader = openHubStorage(storage);
      return reader.startupSnapshot();
    });
    const recovery = pinEvidence(
      authority,
      partitions,
      quarantineEndsAtMs,
      report,
    );
    // Nothing is decided in this run before the log knows of it. The log also
    // refuses it when another start has moved the fence since the replay
    // committed. Such a Hub must not reach its listeners.
    const last = { partition: "directory", seq: recovery.anchor.seq };
    reported(await log.recordRun(authority.fence, null), last);
    reported(await log.withCurrentFence(authority.fence, () => true), last);
    return { authority, authorityGeneration, schemaVersion, recovery };
  } catch (error) {
    authority[Symbol.dispose]();
    throw error;
  }
}

/** Refuse a database that `restore` could not open. This checks every entry of
 * the log, and changes neither the log nor the database. */
export async function rehearseRestore(
  ports: RecoveryPorts,
  storage: ListenerStorageConfig,
) {
  const current = await ports.coordinator.readCoordinator(
    storage.instance.instanceId,
  );
  if (!current.ok) diagnose(ports.onFailure, current.code);
  const expectedFence = verified(current);
  verified(
    await rehearseRecovery(storage, {
      ...ports,
      expectedFence,
      reason: "restore",
    }),
  );
}

type Logger = Pick<BoundedLogger, "log">;

const diagnostics = (logger: Logger) => ({
  onDiagnostic: ({ kind }: { kind: "deadline" | "database-error" }) =>
    logger.log({ level: "error", event: "hub.recovery", fields: { kind } }),
});

const failures =
  (logger: Logger) => (error: unknown, context?: FailureContext) =>
    logger.log({
      level: "error",
      event: "hub.recovery-failure",
      fields: failureFields(error, context),
    });

/** Rehearse a restore through the PostgreSQL log. */
export async function connectRehearsal(
  url: string,
  readOperatorUrl: () => string,
  storage: ListenerStorageConfig,
  logger: Logger,
) {
  const options = diagnostics(logger);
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
  await rehearseRestore(
    { log, coordinator, onFailure: failures(logger) },
    storage,
  );
}

/** Recover through the PostgreSQL log. The operator connection closes before
 * this returns, the writer connection with the returned authority. */
export async function connectRecovery(
  url: string,
  readOperatorUrl: () => string,
  storage: ListenerStorageConfig,
  clock: HubClock,
  logger: Logger,
  reason: Reason = "reconcile",
  beforeFence?: () => Promise<void>,
) {
  const options = diagnostics(logger);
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
      {
        log,
        coordinator,
        onFailure: failures(logger),
        ...(beforeFence ? { beforeFence } : {}),
      },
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
