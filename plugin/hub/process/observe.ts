/**
 * How the serve process observes the hub
 * ([design/control-plane.md § Observability](../../../design/control-plane.md#observability)):
 * the observability port every unit emits through (the local log, then
 * the taps), the metric windows `health` reads, the job runs it judges, the
 * sources it gathers from the database and the ledger every `REFRESH_MS`,
 * the optional sinks, and `health` itself, served to hosts and on the feed
 * listener and written to `health.json` for `jig doctor hub`.
 */
import { join } from "node:path";
import { ok } from "../../shared/outcome.ts";
import { evaluateHealth, type HealthReport } from "../core/health.ts";
import { hostJson } from "../core/host-enrollment.ts";
import { metricWindows } from "../core/metric-windows.ts";
import type { ObservabilityPort } from "../core/observability.ts";
import type { HubPorts } from "../core/ports.ts";
import { codedResponse } from "../core/routes.ts";
import type { RequestHandler } from "../core/serving.ts";
import { METRIC } from "../core/signals.ts";
import type { UnitContext } from "../core/unit.ts";
import { SWEEP_JOB } from "../core/world-scheduling.ts";
import { writeHealthRecord } from "./health-record.ts";
import {
  type HealthSources,
  NO_SOURCES,
  readHealthSources,
  type SourceFailure,
} from "./health-sources.ts";
import {
  HUB_JOB_CADENCES,
  type JobRunLog,
  observedRunner,
  WALKS,
} from "./job-runs.ts";
import {
  processObservability,
  reportThrown,
  type TelemetryRecord,
  type TelemetryTap,
  tappedObservability,
} from "./observability.ts";
import type { JobRunner } from "./runner.ts";
import { NO_OBSERVABILITY } from "./settings-observability.ts";
import type { HubSettings } from "./settings.ts";
import { type HubSinks, hubSinks } from "./sinks.ts";
import type { HubSqlite } from "./sqlite.ts";

/** How often the sources `health` reads are gathered again and `health.json` written. */
export const REFRESH_MS = 30_000;

const OBSERVE_UNIT: UnitContext = {
  unit: "hub:observe",
  signal: new AbortController().signal,
  deadlineAt: Number.MAX_SAFE_INTEGER,
};

export interface ObserverOptions {
  readonly settings: Pick<HubSettings, "database" | "observability">;
  readonly sqlite: HubSqlite;
  readonly clock: Pick<HubPorts["clock"], "now">;
  readonly version: string;
  /** The port the local log goes through; the process adapter's on standard error when absent. */
  readonly base?: ObservabilityPort;
  readonly fetchImpl?: typeof fetch;
  /** Optional off-main-thread reader used by the periodic 30s refresh timer. */
  readonly readSourcesAsync?: (
    kept: HealthSources,
    now: number,
  ) => Promise<{
    readonly sources: HealthSources;
    readonly failures: readonly SourceFailure[];
  }>;
}

export interface HubObserver {
  /** The port every unit emits through. */
  readonly observability: ObservabilityPort;
  /** `runner` with its runs kept for `health`. */
  observeRunner(runner: JobRunner): JobRunner;
  /** `health` now. */
  report(): HealthReport;
  /** The host protocol's `health` call. */
  hostHealth(context: UnitContext): ReturnType<RequestHandler>;
  /** The feed listener's `GET /health`. */
  readonly feedHealth: RequestHandler;
  /** Gathers the sources again, counts what they hold and writes `health.json`. */
  refresh(): void;
  readonly sinks: HubSinks;
  /** Starts the refresh, the sinks' flushes and their first check. */
  start(): void;
  stop(): void;
}

/** The gauges the gathered sources hold: each host's report age, each budget's remaining share, the day's quota spent. */
export function countSources(
  port: ObservabilityPort,
  sources: HealthSources,
  now: number,
): void {
  const gauge = (name: string, value: number, labels: Record<string, string>) =>
    port.metric(OBSERVE_UNIT, { name, value, at: now, labels });
  for (const host of sources.hosts)
    if (host.lastReportAt !== null)
      gauge(METRIC.hostReportAgeMs, Math.max(0, now - host.lastReportAt), {
        host: host.host,
      });
  for (const budget of sources.budgets)
    gauge(
      METRIC.budgetRemainingShare,
      Math.max(0, budget.remaining) / budget.limit,
      {
        credential: budget.credential,
        window: budget.window,
      },
    );
  for (const quota of sources.quota)
    gauge(METRIC.quotaSpent, quota.spent, {
      credential: quota.credential,
      repository: quota.repository,
      operation: quota.operation,
      unit: quota.unit,
    });
}

export function hubObserver(options: ObserverOptions): HubObserver {
  const { clock, sqlite } = options;
  const observability = options.settings.observability ?? NO_OBSERVABILITY;
  const since = clock.now();
  const windows = metricWindows(() => clock.now());
  let sources: HealthSources = NO_SOURCES;
  let log: JobRunLog = { runs: () => [] };
  let timer: ReturnType<typeof setInterval> | null = null;
  /** The newest verified delivery per source since the hub started. */
  const verified = new Map<string, number>();

  const report = (): HealthReport => {
    const known = new Map(
      sources.sources.map((one) => [one.source, one.lastAt]),
    );
    for (const [source, at] of verified)
      known.set(source, Math.max(at, known.get(source) ?? 0));
    return evaluateHealth({
      now: clock.now(),
      since,
      windows,
      jobs: HUB_JOB_CADENCES.map((job) => ({ job, runs: log.runs(job.id) })),
      walks: sources.walks,
      hosts: sources.hosts,
      sources: [...known].map(([source, lastAt]) => ({ source, lastAt })),
      budgets: sources.budgets,
      spend: sources.spend,
      sinks: sinks.states(),
    });
  };
  /** Writes `health.json`; a write that fails is said, with its reason, in the local log. */
  const record = () => {
    const written = writeHealthRecord(options.settings.database, report());
    if (!written.ok)
      late.event(OBSERVE_UNIT, {
        name: "hub.health.unwritable",
        at: clock.now(),
        code: written.failure.code,
        fields: { reason: written.failure.reason },
      });
  };
  /** A sink check or flush that rejected: a defect, never an unhandled rejection. */
  const rejected = (thrown: unknown) =>
    reportThrown(late, "hub:sinks", "sinks", thrown, () => clock.now());
  // The sinks count their results through the port their own tap feeds.
  let tapped: ObservabilityPort | null = null;
  const late: ObservabilityPort = {
    event: (context, event) => tapped?.event(context, event) ?? ok(undefined),
    metric: (context, sample) =>
      tapped?.metric(context, sample) ?? ok(undefined),
    span: (context, span) => tapped?.span(context, span) ?? ok(undefined),
    defect: (context, defect) =>
      tapped?.defect(context, defect) ?? ok(undefined),
  };
  const sinks = hubSinks({
    settings: observability,
    ledger: join(options.settings.database, "outbound.sqlite"),
    version: options.version,
    ports: { clock, observability: late },
    ...(options.fetchImpl === undefined
      ? {}
      : { fetchImpl: options.fetchImpl }),
    onResult: record,
  });
  /** Keeps a metric for `health`: its windows, a source's newest verified delivery, a sweep's end. */
  const keep = (sample: TelemetryRecord & { value: number }) => {
    const labels = sample.labels ?? {};
    windows.record({ ...sample, labels });
    if (sample.name === METRIC.webhookVerified && labels.source !== undefined)
      verified.set(labels.source, sample.at);
    if (sample.name === METRIC.worldWalkMs && labels.job === SWEEP_JOB)
      sinks.check("sweep").catch(rejected);
  };
  const taps: TelemetryTap[] = [
    (one) => {
      if (one.kind === "metric" && one.value !== undefined)
        keep({ ...one, value: one.value });
    },
    sinks.tap,
  ];
  const port = tappedObservability(
    options.base ?? processObservability(),
    taps,
    () => clock.now(),
  );
  tapped = port;

  const applyRead = (read: {
    readonly sources: HealthSources;
    readonly failures: readonly SourceFailure[];
  }) => {
    sources = read.sources;
    if (read.failures.length > 0)
      port.event(OBSERVE_UNIT, {
        name: "hub.health.sources-unreadable",
        at: clock.now(),
        code: "unavailable",
        fields: {
          parts: [...new Set(read.failures.map((one) => one.part))].join(","),
          reason: read.failures.map((one) => one.reason).join("; "),
        },
      });
    countSources(port, sources, clock.now());
    record();
  };

  const refresh = () => {
    const read = readHealthSources(
      {
        sqlite,
        ledger: join(options.settings.database, "outbound.sqlite"),
        baseline: observability.spendBaseline,
        walks: WALKS,
      },
      sources,
      clock.now(),
    );
    applyRead(read);
  };

  let stopped = false;
  let refreshing = false;
  const refreshPeriodic = () => {
    const asyncReader = options.readSourcesAsync;
    if (asyncReader === undefined) {
      refresh();
      return;
    }
    if (refreshing || stopped) return;
    refreshing = true;
    void asyncReader(sources, clock.now())
      .then((read) => {
        if (!stopped) applyRead(read);
      })
      .catch(rejected)
      .finally(() => {
        refreshing = false;
      });
  };

  return {
    observability: port,
    observeRunner: (runner) => {
      const observed = observedRunner(runner, { clock, observability: port });
      log = observed.log;
      return observed.runner;
    },
    report,
    hostHealth: async () => ok(hostJson(report())),
    feedHealth: async (_context, request) =>
      request.method === "GET"
        ? ok(hostJson(report()))
        : ok(
            codedResponse(405, "method-not-allowed", "health is read with GET"),
          ),
    refresh,
    sinks,
    start: () => {
      stopped = false;
      refresh();
      sinks.start();
      sinks.check("start").catch(rejected);
      if (timer !== null) return;
      timer = setInterval(refreshPeriodic, REFRESH_MS);
      timer.unref?.();
    },
    stop: () => {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      timer = null;
      sinks.stop();
      record();
    },
  };
}
