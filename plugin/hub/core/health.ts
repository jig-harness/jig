/**
 * `health`: how the hub is doing, in one answer a host, the dashboard and
 * `jig doctor hub` read
 * ([design/control-plane.md § Observability](../../../design/control-plane.md#observability)).
 *
 * It answers each scheduled job's class (`job-classes.ts`), each feed's
 * age (each webhook source's newest verified delivery, each enrolled
 * host's newest report against the host's cadence), each budget, each
 * threshold row (`health-thresholds.ts`) and each optional sink's last
 * result, and an overall class: the worst of the jobs, the rows and the
 * sinks, in the order green, degraded, stale, red. A sink that is set and
 * whose last export or heartbeat failed is degraded. A host older than its
 * cadence is stale, shown beside the hub's own class but not counted in
 * it, since a host that sleeps says nothing of the hub.
 */
import {
  classifyJob,
  type DeclaredJob,
  type JobClass,
  type JobRunRecord,
} from "./job-classes.ts";
import {
  type ThresholdInput,
  type ThresholdState,
  thresholdStates,
} from "./health-thresholds.ts";
import { METRIC } from "./signals.ts";

export type HealthClass = "green" | "degraded" | "stale" | "red";

const SEVERITY: Readonly<Record<HealthClass, number>> = {
  green: 0,
  degraded: 1,
  stale: 2,
  red: 3,
};

/** The optional sinks: an OTLP collector and an external heartbeat monitor. */
export type SinkName = "collector" | "monitor";

/** What the adapter knows of one sink's exports. */
export interface SinkState {
  readonly sink: SinkName;
  /** Whether the settings name it; an unset sink is never judged. */
  readonly set: boolean;
  readonly lastAttemptAt: number | null;
  readonly lastSuccessAt: number | null;
  /** The last attempt's failure class; null when it succeeded or none was made. */
  readonly lastCode: string | null;
}

/** A host's report feed: its newest report against its cadence. */
export interface HostFeed {
  readonly host: string;
  readonly lastReportAt: number | null;
  /** How often the host reports, with its grace. */
  readonly cadenceMs: number;
  readonly graceMs: number;
}

/** A webhook source's feed: its newest verified delivery. */
export interface SourceFeed {
  readonly source: string;
  readonly lastAt: number | null;
}

export interface HealthInput extends ThresholdInput {
  /** When the hub started, from which its job runs are kept. */
  readonly since: number;
  readonly jobs: readonly {
    readonly job: DeclaredJob;
    readonly runs: readonly JobRunRecord[];
  }[];
  readonly hosts: readonly HostFeed[];
  readonly sources: readonly SourceFeed[];
  readonly sinks: readonly SinkState[];
}

export interface FeedAge {
  readonly feed: string;
  readonly ageMs: number | null;
  /** A host's feed is stale past its cadence and grace; a webhook source's is only its age. */
  readonly class: "green" | "stale";
}

export interface SinkHealth extends SinkState {
  readonly class: "green" | "degraded";
}

/** The change feed over the last hour: the calls held now, its wake-ups and the cursors it found expired. */
export interface ChangeFeedSummary {
  readonly held: Readonly<Record<string, number>>;
  readonly wakeups: number;
  readonly cursorsExpired: number;
}

export interface HealthReport {
  readonly at: number;
  readonly class: HealthClass;
  readonly jobs: readonly JobClass[];
  readonly feeds: readonly FeedAge[];
  readonly thresholds: readonly ThresholdState[];
  readonly sinks: readonly SinkHealth[];
  readonly changes: ChangeFeedSummary;
  /** Set for a viewer granted some repositories only: the hub's own jobs, sinks, thresholds and counts were left out, and their empty lists and zeros say nothing. */
  readonly withheld?: true;
}

/** A job's class as the hub's counts it: a run in progress after failures is still degraded. */
function jobHealth(job: JobClass): HealthClass {
  if (job.class !== "running") return job.class;
  return job.consecutiveFailures > 0 ? "degraded" : "green";
}

function sinkHealth(sink: SinkState): SinkHealth {
  const failed =
    sink.set && sink.lastAttemptAt !== null && sink.lastCode !== null;
  return { ...sink, class: failed ? "degraded" : "green" };
}

function feeds(input: HealthInput): FeedAge[] {
  const age = (at: number | null) =>
    at === null ? null : Math.max(0, input.now - at);
  return [
    ...input.sources.map((source) => ({
      feed: `webhook:${source.source}`,
      ageMs: age(source.lastAt),
      class: "green" as const,
    })),
    ...input.hosts.map((host) => {
      const ageMs = age(host.lastReportAt);
      const stale = ageMs === null || ageMs > host.cadenceMs + host.graceMs;
      return {
        feed: `host:${host.host}`,
        ageMs,
        class: stale ? ("stale" as const) : ("green" as const),
      };
    }),
  ];
}

function changeFeed({ now, windows }: HealthInput): ChangeFeedSummary {
  const hour = now - 60 * 60_000;
  const held: Record<string, number> = {};
  for (const sample of windows.latest(METRIC.changesHeld))
    held[sample.labels.kind ?? "host"] = sample.value;
  return {
    held,
    wakeups: windows.sum(METRIC.changesWakeups, hour),
    cursorsExpired: windows.sum(METRIC.changesCursorExpired, hour),
  };
}

/** The worst of `classes`; green for none. */
function worst(classes: readonly HealthClass[]): HealthClass {
  return classes.reduce<HealthClass>(
    (held, next) => (SEVERITY[next] > SEVERITY[held] ? next : held),
    "green",
  );
}

/** The overall hub class from a set of jobs, threshold rows and sinks. */
export function overallHealthClass(
  jobs: readonly JobClass[],
  thresholds: readonly ThresholdState[],
  sinks: readonly SinkHealth[],
): HealthClass {
  return worst([
    ...jobs.map(jobHealth),
    ...thresholds.map((row) => row.class),
    ...sinks.map((sink) => sink.class),
  ]);
}

/** The hub's health now, from what the adapter gathered. */
export function evaluateHealth(input: HealthInput): HealthReport {
  const jobs = input.jobs.map(({ job, runs }) =>
    classifyJob(job, runs, input.now, input.since),
  );
  const thresholds = thresholdStates(input);
  const sinks = input.sinks.map(sinkHealth);
  return {
    at: input.now,
    class: overallHealthClass(jobs, thresholds, sinks),
    jobs,
    feeds: feeds(input),
    thresholds,
    sinks,
    changes: changeFeed(input),
  };
}
