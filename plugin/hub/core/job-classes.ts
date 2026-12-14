/**
 * Each scheduled job's class, as M11's heartbeat classifier puts it
 * ([modules/M11-process-observability/reference/heartbeat](../../../modules/M11-process-observability/reference/heartbeat/README.md)),
 * from the runs the hub saw and the time now:
 *
 * - `green`: the last result is a success, recent enough;
 * - `degraded`: the last results failed, fewer in a row than `redAfter`;
 * - `red`: `redAfter` or more failures in a row;
 * - `stale`: no result inside the cadence plus its grace, which is never
 *   green;
 * - `running`: a run is in progress and the job was otherwise green or
 *   degraded.
 *
 * The plugin ships without the module, so this is the classifier's rule
 * restated over the hub's own run records, and a test holds it to the
 * module's classes. The hub keeps its runs in memory from the moment it
 * started (`since`): a job with no result yet is `running` while the hub
 * is younger than its cadence and grace, and `stale` after that, as M11
 * reads a job whose first run never produced a result.
 */

export type HeartbeatClass = "green" | "degraded" | "red" | "stale" | "running";

/** One job as the hub's cadence registry declares it. */
export interface DeclaredJob {
  readonly id: string;
  readonly cadenceMs: number;
  /** Lateness tolerated before the job is stale. */
  readonly graceMs: number;
  /** How long a run may be in progress before it counts as hung. */
  readonly maxRunMs: number;
  /** Failures in a row that make the job red. */
  readonly redAfter: number;
}

/** One run the hub saw. */
export interface JobRunRecord {
  readonly startedAt: number;
  /** Absent while it runs. */
  readonly finishedAt?: number;
  /** Its failure's code; absent for a success or a run still going. */
  readonly code?: string;
}

export interface JobClass {
  readonly id: string;
  readonly class: HeartbeatClass;
  readonly lastResultAt: number | null;
  readonly lastResult: "success" | "failure" | null;
  /** The last failure's code, when the last result failed. */
  readonly code: string | null;
  readonly consecutiveFailures: number;
}

/**
 * The class of a job with no result yet: running while its first run is
 * still expected, else stale. An empty history counts from the hub's own
 * start, so a job whose first run is not yet due is not stale at startup;
 * only a run in progress under its own maximum keeps a history running,
 * as M11's classifier requires — runs that all hung or were cancelled
 * read stale, never running on the hub's age alone.
 */
function noResultClass(
  runs: readonly JobRunRecord[],
  inProgress: boolean,
  now: number,
  since: number,
  due: number,
): "running" | "stale" {
  const firstAt =
    runs.length === 0 ? since : Math.min(...runs.map((run) => run.startedAt));
  return now - firstAt <= due && (runs.length === 0 || inProgress)
    ? "running"
    : "stale";
}

/** Puts one job in its class from its runs, the time now and when the hub started. */
export function classifyJob(
  job: DeclaredJob,
  runs: readonly JobRunRecord[],
  now: number,
  since: number,
): JobClass {
  const results = runs
    .filter((run) => run.finishedAt !== undefined)
    .sort(
      (a, b) =>
        (b.finishedAt ?? 0) - (a.finishedAt ?? 0) ||
        Number(b.code !== undefined) - Number(a.code !== undefined),
    );
  const inProgress = runs.some(
    (run) =>
      run.finishedAt === undefined && now - run.startedAt <= job.maxRunMs,
  );
  const due = job.cadenceMs + job.graceMs;
  const last = results[0];
  if (last === undefined)
    return {
      id: job.id,
      class: noResultClass(runs, inProgress, now, since, due),
      lastResultAt: null,
      lastResult: null,
      code: null,
      consecutiveFailures: 0,
    };
  const firstSuccess = results.findIndex((run) => run.code === undefined);
  const streak = firstSuccess === -1 ? results.length : firstSuccess;
  const lastAt = last.finishedAt ?? 0;
  const found = {
    id: job.id,
    lastResultAt: lastAt,
    lastResult: last.code === undefined ? "success" : "failure",
    code: last.code ?? null,
    consecutiveFailures: streak,
  } as const;
  if (streak >= job.redAfter) return { ...found, class: "red" };
  if (now - lastAt > due) return { ...found, class: "stale" };
  if (inProgress) return { ...found, class: "running" };
  return { ...found, class: streak > 0 ? "degraded" : "green" };
}
