import { ok, type Failure, type Outcome } from "../../shared/outcome.ts";
import {
  FAILURE_CLASSES,
  clearsByWaiting,
  outboundOf,
} from "../../shared/outbound/failure.ts";
import { readJobProgress, runJob } from "./jobs.ts";
import { DIRECTORY_PARTITION, repositoryPartition } from "./partitions.ts";
import type { JobHandler } from "./scheduling.ts";
import type { UnitContext } from "./unit.ts";
import { failedToReleaseRead } from "./world-sweep-retry.ts";
import {
  completeDueRead,
  takeDueRead,
  type TargetKind,
} from "./world-operations.ts";
import type { WorldReader } from "./world-reader.ts";
import { refreshWorld, type WorldJobPorts } from "./world-refresh.ts";

export const MARKED_JOB = "world:marked";
const TIMEOUT_MS = 30_000;
const READ_TIMEOUT_MS = 25_000;
// Leave time to record a retry and save the job's cursor after a slow read.
const SETTLE_MS = 3_000;
const READS_PER_PARTITION = 8;
// The longest a marked read waits for the reset a rate limit names. The
// forge's primary limit resets within the hour, so a header beyond that is
// out of range; deferring to it as given would hold the target stale for
// years. A read that meets the limit again defers to the newer reset.
const MAX_RESET_WAIT_MS = 60 * 60_000;

/**
 * When a rate-limited read is next due, from the reset its failure names, or
 * null when the value cannot be a deadline for this read: a fractional or
 * absurd millisecond value is not trusted, and a wait longer than the forge's
 * own window is cut to it.
 */
function resetBefore(until: number | undefined, at: number): number | null {
  if (until === undefined || !Number.isFinite(until)) return null;
  const reset = Math.round(until);
  if (!Number.isSafeInteger(reset)) return null;
  const wait = reset - at;
  return wait > 0 ? at + Math.min(wait, MAX_RESET_WAIT_MS) : null;
}

type Progress = {
  readonly partitions: readonly string[];
  readonly index: number;
  readonly reads?: number;
};

/** The bounded context and cleanup for one upstream marked read. */
function readBudget(
  ports: WorldJobPorts,
  context: UnitContext,
  deadlineAt: number,
): {
  readonly context: UnitContext;
  readonly expired: () => boolean;
  readonly close: () => void;
} {
  const stop = new AbortController();
  const timer = setTimeout(
    () => stop.abort(),
    Math.max(0, deadlineAt - ports.clock.now()),
  );
  return {
    context: {
      ...context,
      deadlineAt,
      signal: AbortSignal.any([context.signal, stop.signal]),
    },
    expired: () => stop.signal.aborted || ports.clock.now() >= deadlineAt,
    close: () => clearTimeout(timer),
  };
}

async function retryMarkedRead(
  ports: WorldJobPorts,
  unit: UnitContext,
  partition: string,
  target: string,
  recoverAt: number,
  failure: Failure,
  retryBudgetExpired: boolean,
): Promise<Outcome<void>> {
  const at = ports.clock.now();
  ports.observability.event(unit, {
    name: "hub.world.marked-read-failed",
    at,
    code: failure.code,
    fields: { partition, target, retryBudgetExpired, reason: failure.reason },
  });
  // A target the forge does not show (gone, or in a repository the App
  // cannot see), one it rate-limits, or a read that ran out of its budget
  // backs off, so the job goes on to other due targets instead of taking it
  // again as soon as its claim lapses. A rate-limited read waits for the
  // reset the forge names; without one, or when the named reset has already
  // passed, it backs off like a timeout.
  const until = outboundOf(failure)?.until;
  const reset = failure.code === "rate-limited" ? resetBefore(until, at) : null;
  if (
    !failedToReleaseRead(failure) &&
    (retryBudgetExpired ||
      failure.code === "too-costly" ||
      failure.code === "not-found" ||
      failure.code === "rate-limited")
  ) {
    const deferred = await ports.storage.run(unit, partition, completeDueRead, {
      target,
      recoverAt,
      ...(reset !== null
        ? { notBefore: reset }
        : { retryFrom: at, rateLimited: failure.code === "rate-limited" }),
    });
    return deferred.ok ? ok(undefined) : deferred;
  }
  const code = FAILURE_CLASSES.find((candidate) => candidate === failure.code);
  return code !== undefined && clearsByWaiting(code)
    ? ok(undefined)
    : { ok: false, failure };
}

/** Refresh a claimed target and settle its mark while the job still has time to write. */
async function readMarked(
  ports: WorldJobPorts,
  reader: WorldReader,
  unit: UnitContext,
  partition: string,
  {
    target,
    kind,
    recoverAt,
    deadlineAt,
  }: {
    readonly target: string;
    readonly kind: TargetKind;
    readonly recoverAt: number;
    readonly deadlineAt: number;
  },
): Promise<Outcome<void>> {
  const budget = readBudget(ports, unit, deadlineAt);
  const read = await refreshWorld(
    ports,
    reader,
    budget.context,
    partition,
    target,
    kind,
    false,
  ).finally(budget.close);
  if (!read.ok) {
    const code = read.failure.code;
    const retryBudgetExpired =
      (code === "aborted" || code === "unreachable") &&
      budget.expired() &&
      !unit.signal.aborted;
    return retryMarkedRead(
      ports,
      unit,
      partition,
      target,
      recoverAt,
      read.failure,
      retryBudgetExpired,
    );
  }
  if (!read.value) return ok(undefined);
  const completed = await ports.storage.run(unit, partition, completeDueRead, {
    target,
    recoverAt,
  });
  return completed.ok ? ok(undefined) : completed;
}

const CHUNK_RESUME_MS = 2_000;

async function hasPendingMarkedWork(
  ports: WorldJobPorts,
  context: UnitContext,
  job: string,
  repositories: (context: UnitContext) => Outcome<readonly string[]>,
  hasDueDirectory: (context: UnitContext) => Outcome<boolean>,
): Promise<Outcome<boolean>> {
  const held = await readJobProgress<Progress>(
    ports,
    context,
    DIRECTORY_PARTITION,
    job,
  );
  if (!held.ok) return held;
  if (held.value !== null) return ok(true);
  const dueRepos = repositories(context);
  if (!dueRepos.ok) return dueRepos;
  if (dueRepos.value.length > 0) return ok(true);
  return hasDueDirectory(context);
}

/** Read a due mark once. A crash or failed resource read leaves its recovery mark due. */
export function markedHandler(
  ports: WorldJobPorts,
  reader: WorldReader,
  repositories: (context: UnitContext) => Outcome<readonly string[]>,
  hasDueDirectory?: (context: UnitContext) => Outcome<boolean>,
): JobHandler {
  return async (context, run) => {
    // Skip taking a write lease when no checkpoint is open and no partition has a due mark.
    if (hasDueDirectory !== undefined) {
      const pending = await hasPendingMarkedWork(
        ports,
        context,
        run.job,
        repositories,
        hasDueDirectory,
      );
      if (!pending.ok) return pending;
      if (!pending.value) return ok(undefined);
    }
    let yielded = false;
    const ran = await runJob<Progress, string>(
      ports,
      {
        job: run.job,
        partition: DIRECTORY_PARTITION,
        timeoutMs: TIMEOUT_MS,
        leaseMs: TIMEOUT_MS,
        stop: context.signal,
      },
      async (unit, progress) => {
        if (progress === null) {
          const known = repositories(unit);
          return known.ok
            ? ok({
                progress: {
                  index: 0,
                  partitions: [
                    DIRECTORY_PARTITION,
                    ...known.value.map(repositoryPartition),
                  ],
                },
                done: false,
              })
            : known;
        }
        const partition = progress.partitions[progress.index];
        if (partition === undefined) return ok({ progress, done: true });
        const reads = progress.reads ?? 0;
        const advance = { ...progress, index: progress.index + 1, reads: 0 };
        const now = ports.clock.now();
        const deadlineAt = now + READ_TIMEOUT_MS;
        // Yield without claiming the target if the next read cannot get a full budget.
        if (deadlineAt + SETTLE_MS > unit.deadlineAt) {
          yielded = true;
          return ok({ progress, done: false, yield: true });
        }
        if (reads >= READS_PER_PARTITION)
          return ok({ progress: advance, done: false });

        // Keep the obligation until the read succeeds. A newer mark refreshes
        // the due time independently of this attempt's completion.
        const recoverAt = now + TIMEOUT_MS;
        const due = await ports.storage.run(unit, partition, takeDueRead, {
          now,
          recoverAt,
        });
        if (!due.ok) return due;
        if (due.value === null) return ok({ progress: advance, done: false });
        const read = await readMarked(ports, reader, unit, partition, {
          ...due.value,
          recoverAt,
          deadlineAt,
        });
        return read.ok
          ? ok({ progress: { ...progress, reads: reads + 1 }, done: false })
          : read;
      },
    );
    if (ran.ok && yielded)
      void ports.scheduling?.wakeAfter?.(context, run.job, CHUNK_RESUME_MS);
    return ran.ok ? ok(undefined) : ran;
  };
}
