/**
 * The hub's scheduled jobs as `health` judges them: each job's cadence,
 * as `plugin/hub/telemetry/scheduled-jobs.yaml` declares it for M11's
 * heartbeat classifier (a test holds the two together), and the runs the
 * serve process handed its worker since it started, each counted
 * (`hub_job_runs`, `hub_job_run_ms`).
 */
import { APPLY_JOB } from "../core/webhooks.ts";
import type { DeclaredJob, JobRunRecord } from "../core/job-classes.ts";
import type { HubPorts } from "../core/ports.ts";
import { REDRIVE_JOB } from "../core/redrive.ts";
import { METRIC } from "../core/signals.ts";
import { TRIM_JOB } from "../core/trimming.ts";
import type { UnitContext } from "../core/unit.ts";
import { MARKED_JOB } from "../core/world-marked.ts";
import { ACTIVE_JOB, SWEEP_JOB } from "../core/world-scheduling.ts";
import { ACTIVE_INTERVAL_MS } from "../core/world-refresh.ts";
import { SWEEP_MS } from "../core/world-sweep.ts";
import { BACKUP_JOB } from "./backup.ts";
import type { JobRunner } from "./runner.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * Each job's cadence. A job polled every few seconds (the apply job, the
 * world view's jobs) is declared at a minute, the shortest cadence M11's
 * registry writes; its walks' own cadences are `WALKS`.
 */
export const HUB_JOB_CADENCES: readonly DeclaredJob[] = [
  {
    id: APPLY_JOB,
    cadenceMs: MINUTE_MS,
    graceMs: MINUTE_MS,
    maxRunMs: MINUTE_MS,
    redAfter: 3,
  },
  {
    id: MARKED_JOB,
    cadenceMs: MINUTE_MS,
    graceMs: MINUTE_MS,
    maxRunMs: MINUTE_MS,
    redAfter: 3,
  },
  {
    id: ACTIVE_JOB,
    cadenceMs: MINUTE_MS,
    graceMs: MINUTE_MS,
    maxRunMs: MINUTE_MS,
    redAfter: 3,
  },
  {
    id: SWEEP_JOB,
    cadenceMs: MINUTE_MS,
    graceMs: MINUTE_MS,
    maxRunMs: MINUTE_MS,
    redAfter: 3,
  },
  {
    id: REDRIVE_JOB,
    cadenceMs: 10 * MINUTE_MS,
    graceMs: 5 * MINUTE_MS,
    maxRunMs: 10 * MINUTE_MS,
    redAfter: 2,
  },
  {
    id: TRIM_JOB,
    cadenceMs: HOUR_MS,
    graceMs: 15 * MINUTE_MS,
    maxRunMs: 15 * MINUTE_MS,
    redAfter: 2,
  },
  {
    id: BACKUP_JOB,
    cadenceMs: 24 * HOUR_MS,
    graceMs: 6 * HOUR_MS,
    maxRunMs: 15 * MINUTE_MS,
    redAfter: 1,
  },
];

/** The walks over the world view, each due once a cadence: the re-validation and the sweep. */
export const WALKS: readonly {
  readonly job: string;
  readonly cadenceMs: number;
}[] = [
  { job: ACTIVE_JOB, cadenceMs: ACTIVE_INTERVAL_MS },
  { job: SWEEP_JOB, cadenceMs: SWEEP_MS },
];

/** The most runs kept per job. */
const KEPT_RUNS = 50;

export interface JobRunLog {
  /** The runs of `job` since the hub started, oldest first. */
  runs(job: string): readonly JobRunRecord[];
}

type ObservedPorts = Pick<HubPorts, "observability" | "clock">;

const JOBS_UNIT: UnitContext = {
  unit: "hub:jobs",
  signal: new AbortController().signal,
  deadlineAt: Number.MAX_SAFE_INTEGER,
};

/** `runner` with each run it hands on kept in the log and counted. */
export function observedRunner(
  runner: JobRunner,
  ports: ObservedPorts,
): { readonly runner: JobRunner; readonly log: JobRunLog } {
  const kept = new Map<string, JobRunRecord[]>();
  const keep = (job: string, run: JobRunRecord, replacing?: JobRunRecord) => {
    const list = kept.get(job) ?? [];
    const index = replacing === undefined ? -1 : list.indexOf(replacing);
    if (index === -1) list.push(run);
    else list[index] = run;
    if (list.length > KEPT_RUNS) list.splice(0, list.length - KEPT_RUNS);
    kept.set(job, list);
  };
  return {
    log: { runs: (job) => kept.get(job) ?? [] },
    runner: {
      stop: () => runner.stop(),
      run: async (job, dueAt) => {
        const started: JobRunRecord = { startedAt: ports.clock.now() };
        keep(job, started);
        const ran = await runner.run(job, dueAt);
        const finishedAt = ports.clock.now();
        const code = ran.ok ? undefined : ran.failure.code;
        keep(
          job,
          { ...started, finishedAt, ...(code === undefined ? {} : { code }) },
          started,
        );
        ports.observability.metric(JOBS_UNIT, {
          name: METRIC.jobRuns,
          value: 1,
          at: finishedAt,
          labels: { job, result: code ?? "ok" },
        });
        ports.observability.metric(JOBS_UNIT, {
          name: METRIC.jobRunMs,
          value: Math.max(0, finishedAt - started.startedAt),
          at: finishedAt,
          labels: { job },
        });
        return ran;
      },
    },
  };
}
