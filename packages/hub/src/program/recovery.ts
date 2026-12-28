import {
  EMPTY_RECOVERY_CHECKPOINT,
  type HostedRecoveryLog,
  type RecoveryCoordinatorPort,
  type RecoveryFailureCode,
  type RecoveryFence,
  type RecoveryResult,
} from "../recovery-log/port.ts";
import { matchesFence } from "../recovery-log/integrity.ts";
import type { HubStartupEvidence } from "../server/types.ts";
import type { HubClock } from "../core/clock.ts";
import type { PushTransitionKeys } from "../storage/push-seed.ts";
import type { ListenerStorageConfig } from "../storage/connection.ts";
import { databaseOf, type HubDatabase } from "../storage/database.ts";
import type {
  HubRecoveryOptions,
  RecoveredHubStorage,
} from "../storage/index.ts";
import { diagnose, type FailureContext } from "../storage/recover.ts";
import type { RecoverySource } from "./config.ts";
import { FAILURE_EVENT, failureFields } from "./failure-fields.ts";
import { Refusal, checked, checkedAsync, primary } from "./failure.ts";
import {
  connect,
  type Logger,
  type Meet,
  type RecoveryConnection,
} from "./recovery-connection.ts";

type Reason = HubRecoveryOptions["reason"];

export interface RecoveryPorts {
  readonly log: HostedRecoveryLog;
  readonly coordinator: RecoveryCoordinatorPort;
  /** Where the log is, when it is a file. */
  readonly logPath?: string;
  /** Receives what stopped a recovery or its rehearsal, or paused the Hub. */
  readonly onFailure?: NonNullable<HubRecoveryOptions["onFailure"]>;
  /** Told of a work item whose records can't be read, and when they can. */
  readonly onUnreadableWork?: NonNullable<
    HubRecoveryOptions["onUnreadableWork"]
  >;
  /** Looks at what the recovery will leave, while it is rehearsed. */
  readonly onRehearsed?: NonNullable<HubRecoveryOptions["onRehearsed"]>;
  /** Runs after the rehearsal. What it refuses has changed nothing. */
  readonly beforeFence?: () => Promise<void>;
  /** Told of the new fence once the log has confirmed it. */
  readonly onFenced?: NonNullable<HubRecoveryOptions["onFenced"]>;
  /** The package that starts, for a handover that was prepared to it. */
  readonly hubDigest?: string;
  /** Inspects replayed decisions so Push keeps transition first positions. */
  readonly pushTransitionKeys?: PushTransitionKeys | undefined;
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

type Partitions = Awaited<ReturnType<HubDatabase["snapshot"]>>["partitions"];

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
  {
    log,
    coordinator,
    logPath,
    onFailure,
    onUnreadableWork,
    onRehearsed,
    beforeFence,
    onFenced,
    hubDigest,
    pushTransitionKeys,
  }: RecoveryPorts,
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
  const { instance } = storage;
  const database = checked("storage-unavailable", () => databaseOf(storage));
  const current = await coordinator.readCoordinator(instance.instanceId);
  if (logPath && !current.ok && current.code === "unknown-head") {
    report(current.code);
    throw Refusal.foreignLog(logPath);
  }
  const expectedFence = reported(current);
  // Only an older log lacks a fence under which this database was written.
  if (
    logPath &&
    (await checkedAsync("storage-unavailable", database.lastFence)) >
      expectedFence.coordinatorFenceToken
  ) {
    report("local-ahead");
    throw Refusal.olderLog(logPath);
  }
  let cleanStop = false;
  if (reason === "reconcile") {
    const recorded = reported(await coordinator.readRun(instance.instanceId));
    if (
      !(await checkedAsync("storage-unavailable", () =>
        database.isLastRuns(recorded),
      ))
    ) {
      report("restore-required");
      throw Refusal.restore();
    }
    cleanStop = typeof recorded?.stoppedCommits === "number";
  }
  const options = {
    log,
    coordinator,
    expectedFence,
    reason,
    now: clock.wallMs,
    ...(hubDigest === undefined ? {} : { start: { hubDigest, cleanStop } }),
    ...(onFailure ? { onFailure } : {}),
    ...(onUnreadableWork ? { onUnreadableWork } : {}),
    ...(onFenced ? { onFenced } : {}),
    ...(pushTransitionKeys ? { pushTransitionKeys } : {}),
  };
  verified(
    await database.rehearse({
      ...options,
      ...(onRehearsed ? { onRehearsed } : {}),
    }),
  );
  await beforeFence?.();
  const authority = verified(await database.recover(options));
  try {
    const {
      schemaVersion,
      quarantineEndsAtMs,
      authorityGeneration,
      partitions,
    } = await checkedAsync("storage-unavailable", database.snapshot);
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

/** The files that a recovery log keeps on this machine. */
export const logFiles = (source: RecoverySource): string[] =>
  "logPath" in source
    ? [source.logPath, ...(source.copyPath ? [source.copyPath] : [])]
    : [];

/** Ends a start that was only tried. */
class Proven extends Error {}

/** What a start gives its recovery to check and record. */
export type RecoveryChecks = Pick<
  RecoveryPorts,
  "hubDigest" | "pushTransitionKeys"
>;

/** Prove, for a Hub that paused under `fence`, that the recovery of its next
 * start would succeed: room for its first writes, and the same checks in the
 * same order, up to where it would first change something. Another start that
 * moved the fence before or during this is refused, because ours would take the
 * Hub away from it. */
export async function proveRecovery(
  source: RecoverySource,
  storage: ListenerStorageConfig,
  clock: HubClock,
  logger: Logger,
  fence: RecoveryFence,
  checks: RecoveryChecks,
): Promise<void> {
  await using connection = connect(source, logger);
  const { log, logPath } = connection;
  try {
    await using coordinator = connection.openCoordinator();
    const requireOurFence = async () => {
      const current = verified(
        await coordinator.readCoordinator(fence.instanceId),
      );
      if (!matchesFence(current, fence))
        throw new Refusal(
          "recovery-unsafe",
          undefined,
          "another start took over",
        );
    };
    await requireOurFence();
    // First, because a rehearsal copies the database and names no full disk.
    if (!("logPath" in source))
      // The row of the run that serves, which stays as it is.
      verified(await log.recordRun(fence, null));
    await databaseOf(storage).requireRoom(logFiles(source));
    try {
      await recoverAuthority(
        {
          log,
          coordinator,
          onFailure: failures(logger),
          ...(logPath === undefined ? {} : { logPath }),
          ...checks,
          // The room and the rehearsal can take long enough for another start.
          async beforeFence() {
            await requireOurFence();
            throw new Proven();
          },
        },
        storage,
        clock,
        "reconcile",
      );
    } catch (error) {
      if (!(error instanceof Proven)) throw error;
    }
  } catch (error) {
    throw explained(error, connection);
  }
}

/** Refuse a database that `restore`, or a start, could not open. A restore
 * checks every entry of the log. This changes neither the log nor the
 * database. */
export async function rehearseRestore(
  ports: RecoveryPorts,
  storage: ListenerStorageConfig,
  reason: Reason = "restore",
) {
  const current = await ports.coordinator.readCoordinator(
    storage.instance.instanceId,
  );
  if (!current.ok) diagnose(ports.onFailure, current.code);
  const expectedFence = verified(current);
  const result = await databaseOf(storage).rehearse({
    ...ports,
    expectedFence,
    reason,
  });
  // Another start opened the log meanwhile: the database is not at fault.
  if (!result.ok && result.code === "stale-fence") throw Refusal.busy(result);
  return verified(result);
}

export const failures =
  (logger: Logger) => (error: unknown, context?: FailureContext) =>
    logger.log({
      level: "error",
      event: "hub.recovery-failure",
      fields: failureFields(error, context),
    });

export const RECOVERY_LOG_EVENTS = {
  "hub.recovery-failure": FAILURE_EVENT,
  "hub.work-unreadable": {
    workId: "work-id",
    attempt: "finite",
    readable: "flag",
  },
} as const;

/** Names a work item with a damaged record, and never what the record has. */
export const unreadableWork =
  (logger: Logger): NonNullable<HubRecoveryOptions["onUnreadableWork"]> =>
  (found) =>
    logger.log({
      level: found.readable ? "info" : "error",
      event: "hub.work-unreadable",
      fields: { ...found },
    });

/** A log in a file knows better why it refused than the recovery that failed
 * on it. */
export function explained(error: unknown, connection: RecoveryConnection) {
  const fault = connection.fault();
  if (fault) return Refusal.log(fault, error);
  if (primary(error) instanceof Refusal) return error;
  return new Refusal("recovery-unavailable", error);
}

/** Rehearse a restore through the configured log. */
export async function connectRehearsal(
  source: RecoverySource,
  storage: ListenerStorageConfig,
  logger: Logger,
) {
  await using connection = connect(source, logger);
  const { log } = connection;
  await using coordinator = connection.openCoordinator();
  try {
    return await rehearseRestore(
      { log, coordinator, onFailure: failures(logger) },
      storage,
    );
  } catch (error) {
    throw explained(error, connection);
  }
}

/** Recover through the configured log. The operator's handle closes before
 * this returns, the Hub's own with the returned authority. */
export async function connectRecovery(
  source: RecoverySource,
  storage: ListenerStorageConfig,
  clock: HubClock,
  logger: Logger,
  reason: Reason = "reconcile",
  checks: Pick<
    RecoveryPorts,
    | "onRehearsed"
    | "beforeFence"
    | "onFenced"
    | "hubDigest"
    | "pushTransitionKeys"
  > = {},
  meet?: Meet,
) {
  const connection = connect(source, logger, meet);
  const report = failures(logger);
  const { log, logPath } = connection;
  try {
    await using coordinator = connection.openCoordinator();
    const recovered = await recoverAuthority(
      {
        log,
        coordinator,
        onFailure(error, context) {
          meet?.(error);
          report(error, context);
        },
        onUnreadableWork: unreadableWork(logger),
        ...(logPath === undefined ? {} : { logPath }),
        ...checks,
      },
      storage,
      clock,
      reason,
    );
    return {
      ...recovered,
      async [Symbol.asyncDispose]() {
        await recovered.authority.stop();
        await connection[Symbol.asyncDispose]();
      },
    };
  } catch (error) {
    await using _close = connection;
    throw explained(error, connection);
  }
}
