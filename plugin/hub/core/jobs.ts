/**
 * The job helper: runs one run of a scheduled job under its deadline and
 * its lease ([design/control-plane.md § Concurrency and failures](../../../design/control-plane.md#concurrency-and-failures)).
 *
 * Background work runs only as jobs, each idempotent, resumable from the
 * progress it stores, and held by a lease row so two runs of one job never
 * overlap. A run is one unit (`runUnit`): it takes the job's lease row,
 * reads the progress an earlier run left, and runs the job's steps one at a
 * time, storing the progress after each while it still holds the lease and
 * renewing the lease as it does. It stops when the unit's signal aborts,
 * when its deadline passes, or when another run took the lease over, and
 * it finishes the job (clearing its progress and lease) when a step says
 * it is done. A run that finds the lease held by a live run does not run
 * at all, which is no failure.
 *
 * A run's lease always outlives its deadline: a spec whose lease is
 * shorter than its timeout is a defect, refused before the run starts.
 * The lease is taken when the run starts and renewed after each step, so
 * while the run may still act, no other run can take the lease over, even
 * when one step takes most of the run's time. Once the deadline passes, the
 * unit's signal aborts and the storage port refuses every further call of
 * that run, so nothing it does after reaches the store.
 *
 * A run that stops early leaves its lease to lapse and its progress
 * stored: the next run after the lease lapsed resumes from that progress,
 * and redoes at most the step that was running, which is why each step is
 * idempotent.
 *
 * A step that throws what the storage port says is its database's lock, or
 * its database failing to answer (`thrownClass`), fails the run `busy` or
 * `unavailable`, as the same answer from a storage call does, and the next
 * run retries it; any other throw is a defect.
 */
import { Defect, failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  finishJob,
  type JsonValue,
  readJob,
  saveJobProgress,
  takeJobLease,
} from "./operations.ts";
import type { HubPorts } from "./ports.ts";
import type { StorageFailureCode } from "./storage.ts";
import { runUnit, type UnitContext, type UnitOutcome } from "./unit.ts";

export interface JobSpec {
  /** The job's name, its lease row's key. */
  readonly job: string;
  /** The partition the lease row lives in. */
  readonly partition: string;
  /** How long one run may take, a positive whole number of milliseconds. */
  readonly timeoutMs: number;
  /**
   * How long a lease lasts from its taking and from each renewal, a whole
   * number of milliseconds no shorter than `timeoutMs`, so the lease
   * outlives the run's deadline; a run that stops without finishing blocks
   * the next run this long.
   */
  readonly leaseMs: number;
  /** This run's holder id; a fresh random one when absent. */
  readonly holder?: string;
  /** The caller's signal, when it can stop the run early. */
  readonly stop?: AbortSignal;
}

/** Reads the stored checkpoint before deciding whether a recurring job is due. */
export async function readJobProgress<Progress extends JsonValue>(
  ports: Pick<HubPorts, "storage">,
  context: UnitContext,
  partition: string,
  job: string,
): Promise<Outcome<Progress | null, StorageFailureCode>> {
  const held = await ports.storage.run(context, partition, readJob, { job });
  return held.ok
    ? ok((held.value?.progress as Progress | null | undefined) ?? null)
    : held;
}

/** What one step answers: the progress to store, and whether the job is done. */
export interface StepResult<Progress extends JsonValue> {
  readonly progress: Progress;
  readonly done: boolean;
  /** Release the lease after saving a partial chunk. */
  readonly yield?: boolean;
  /** Retain a completion checkpoint for the next scheduled run. */
  readonly retainProgress?: boolean;
}

/**
 * One step of a job, from the progress the last step stored (`null` when
 * the job starts afresh). A step is idempotent: a run that stops during it
 * leaves the next run to do it again.
 */
export type JobStep<Progress extends JsonValue, Code extends string> = (
  context: UnitContext,
  progress: Progress | null,
) => Promise<Outcome<StepResult<Progress>, Code>>;

/** What a run did: nothing, since another run holds the lease, or how many steps it ran to the job's end. */
export type JobRunAnswer =
  | { readonly ran: false; readonly holder: string; readonly until: number }
  | { readonly ran: true; readonly steps: number };

/** How a run fails beyond its steps' own codes: the store, or a lease another run took. */
export type JobFailureCode = StorageFailureCode | "lease-lost";

/**
 * Runs one step, turning a throw the storage port recognizes as its
 * database's lock or outage into that failure; a `Defect`, or anything the
 * port does not recognize, is thrown on to the unit's defect boundary.
 */
async function guarded<T, Code extends string>(
  storage: Pick<HubPorts["storage"], "thrownClass">,
  job: string,
  run: () => Promise<Outcome<T, Code>>,
): Promise<Outcome<T, Code | StorageFailureCode>> {
  try {
    return await run();
  } catch (thrown) {
    const kind =
      thrown instanceof Defect ? null : (storage.thrownClass?.(thrown) ?? null);
    if (kind === null) throw thrown;
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    return failed(
      kind,
      `a step of ${job} met a store that could not answer: ${message}`,
      thrown,
    );
  }
}

/**
 * Runs one run of `spec.job` as one unit, under its lease, from its stored
 * progress until a step says it is done.
 */
export function runJob<Progress extends JsonValue, Code extends string>(
  ports: Pick<HubPorts, "clock" | "observability" | "storage">,
  spec: JobSpec,
  step: JobStep<Progress, Code>,
): Promise<UnitOutcome<JobRunAnswer, Code | JobFailureCode>> {
  const { job, partition, leaseMs } = spec;
  const holder = spec.holder ?? crypto.randomUUID();
  const lost = () =>
    failed(
      "lease-lost",
      `the run ${holder} of ${job} no longer holds its lease; another run took it over`,
    );
  const halted = (context: UnitContext) =>
    context.signal.aborted || ports.clock.now() >= context.deadlineAt
      ? failed("aborted", `the run of ${job} was stopped`)
      : null;
  /** Stores the step's progress, or finishes the job: the run's answer when it ends here, else `null`. */
  const settle = async (
    context: UnitContext,
    result: StepResult<Progress>,
    steps: number,
  ): Promise<Outcome<JobRunAnswer, Code | JobFailureCode> | null> => {
    const now = ports.clock.now();
    if (result.done) {
      const finished = await ports.storage.run(context, partition, finishJob, {
        job,
        holder,
        now,
        ...(result.retainProgress ? { progress: result.progress } : {}),
      });
      if (!finished.ok) return finished;
      return finished.value.finished ? ok({ ran: true, steps }) : lost();
    }
    const saved = await ports.storage.run(context, partition, saveJobProgress, {
      job,
      holder,
      now,
      leaseMs,
      progress: result.progress,
      ...(result.yield ? { release: true } : {}),
    });
    if (!saved.ok) return saved;
    return saved.value.saved
      ? result.yield
        ? ok({ ran: true, steps })
        : null
      : lost();
  };
  return runUnit<JobRunAnswer, Code | JobFailureCode>(
    ports,
    {
      name: `job:${job}`,
      timeoutMs: spec.timeoutMs,
      ...(spec.stop === undefined ? {} : { stop: spec.stop }),
    },
    async (context) => {
      if (!Number.isSafeInteger(leaseMs) || leaseMs < spec.timeoutMs)
        throw new Defect(
          `the job ${job}'s lease of ${leaseMs} ms is shorter than its timeout of ${spec.timeoutMs} ms, so another run could take it over while this one still acts`,
        );
      const lease = await ports.storage.run(context, partition, takeJobLease, {
        job,
        holder,
        now: ports.clock.now(),
        leaseMs,
      });
      if (!lease.ok) return lease;
      if (!lease.value.taken)
        return ok({
          ran: false,
          holder: lease.value.holder,
          until: lease.value.until,
        });
      let progress = lease.value.progress as Progress | null;
      for (let steps = 1; ; steps++) {
        // Steps that settle at once chain microtasks, so the unit's timer
        // never gets to run: the deadline is read from the clock, and a
        // macrotask turn lets the timer and a stop signal be delivered.
        await new Promise<void>((resume) => setTimeout(resume, 0));
        const early = halted(context);
        if (early !== null) return early;
        const stepped = await guarded(ports.storage, job, () =>
          step(context, progress),
        );
        // A step can work synchronously past the deadline and settle at
        // once, before the timer runs: what it did is not stored, and a
        // failed result is no different from a successful one.
        const late = halted(context);
        if (late !== null) return late;
        if (!stepped.ok) return stepped;
        progress = stepped.value.progress;
        const settled = await settle(context, stepped.value, steps);
        if (settled !== null) return settled;
      }
    },
  );
}
