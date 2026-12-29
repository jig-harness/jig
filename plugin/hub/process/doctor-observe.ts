/**
 * `jig doctor hub`'s checks of what the running hub observed, read from
 * the `health.json` it writes (`health-record.ts`) rather than by calling
 * it: its overall `health`, each optional sink the settings name (which
 * fails until one export or heartbeat has succeeded, and while the last
 * failed), the sweep's progress, the change feed's subscriptions, and
 * whether admitted deliveries are being applied. A check that needs a
 * webhook source is skipped where the settings serve none.
 */
import type { DoctorCheck } from "../../runtime/component.ts";
import { isoFromMs } from "../../shared/time.ts";
import type { HealthReport, SinkName } from "../core/health.ts";
import type { ThresholdState } from "../core/health-thresholds.ts";
import { APPLY_JOB } from "../core/webhooks.ts";
import { SWEEP_JOB } from "../core/world-scheduling.ts";
import { readHealthRecord } from "./health-record.ts";
import { REFRESH_MS } from "./observe.ts";
import { readServeRecord } from "./serve.ts";
import { NO_OBSERVABILITY } from "./settings-observability.ts";
import type { HubSettings } from "./settings.ts";

const check = (
  id: string,
  status: DoctorCheck["status"],
  detail: string,
  fix?: string,
): DoctorCheck => ({ id, status, detail, ...(fix ? { fix } : {}) });

/** A record older than this, while the hub runs, says the hub stopped refreshing it. */
const STALE_RECORD_MS = 4 * REFRESH_MS;

const START_HUB =
  "start the hub (jig install hub --yes, or jig hub serve) and run jig doctor hub again";

function statusOf(level: string): DoctorCheck["status"] {
  if (level === "green" || level === "running") return "pass";
  return level === "degraded" ? "warn" : "fail";
}

function healthCheck(
  report: HealthReport | null,
  running: boolean,
  now: number,
): DoctorCheck {
  const id = "hub:health";
  if (report === null)
    return running
      ? check(id, "warn", "the running hub has not written its health yet")
      : check(id, "skip", "the hub has not run, so it has no health to read");
  const age = now - report.at;
  if (running && age > STALE_RECORD_MS)
    return check(
      id,
      "fail",
      `the running hub last wrote its health at ${isoFromMs(report.at)}`,
      "restart the hub: its health refresh has stopped",
    );
  const worse = [
    ...report.jobs
      .filter((job) => job.class !== "green" && job.class !== "running")
      .map((job) => `${job.id} ${job.class}`),
    ...report.thresholds
      .filter((row) => row.class !== "green")
      .map((row) => `${row.signal} ${row.class}`),
    ...report.sinks
      .filter((sink) => sink.class !== "green")
      .map((sink) => `${sink.sink} ${sink.class}`),
  ];
  const when = running ? "" : ` when it last ran (${isoFromMs(report.at)})`;
  return check(
    id,
    statusOf(report.class),
    worse.length === 0
      ? `the hub's health is ${report.class}${when}`
      : `the hub's health is ${report.class}${when}: ${worse.join(", ")}`,
  );
}

const SINK_WORDS: Readonly<
  Record<SinkName, { what: string; setting: string; act: string }>
> = {
  collector: {
    what: "the OTLP collector",
    setting: "observability.collector",
    act: "export",
  },
  monitor: {
    what: "the heartbeat monitor",
    setting: "observability.monitor",
    act: "heartbeat",
  },
};

function sinkCheck(
  sink: SinkName,
  set: boolean,
  report: HealthReport | null,
  running: boolean,
): DoctorCheck {
  const id = `hub:${sink}`;
  const { what, setting, act } = SINK_WORDS[sink];
  if (!set) return check(id, "skip", `no ${setting} is set`);
  // The record's sink results name the settings the hub ran with, so when
  // it is not running they may not be these settings: a sink replaced since
  // the last run has not been sent to yet.
  const stale = running
    ? ""
    : " (from the hub's last run; start the hub to send to the settings as they are now)";
  const state = report?.sinks.find((one) => one.sink === sink && one.set);
  if (state?.lastAttemptAt == null)
    return check(
      id,
      "fail",
      `${what} is set, and the hub has not sent to it yet`,
      START_HUB,
    );
  const never = state.lastSuccessAt === null ? "; none has succeeded yet" : "";
  return state.lastCode === null
    ? check(
        id,
        "pass",
        `${what} took the hub's last ${act} at ${isoFromMs(state.lastAttemptAt)}${stale}`,
      )
    : check(
        id,
        "fail",
        `the last ${act} to ${what} failed (${state.lastCode}) at ${isoFromMs(state.lastAttemptAt)}${never}${stale}`,
        `check ${setting} in the settings file and that ${what} is reachable from the hub`,
      );
}

function rowOf(
  report: HealthReport,
  signal: string,
): ThresholdState | undefined {
  return report.thresholds.find((row) => row.signal === signal);
}

const STATUS_ORDER: readonly DoctorCheck["status"][] = ["pass", "warn", "fail"];

function worseStatus(
  a: DoctorCheck["status"],
  b: DoctorCheck["status"],
): DoctorCheck["status"] {
  return STATUS_ORDER.indexOf(a) >= STATUS_ORDER.indexOf(b) ? a : b;
}

/** What a threshold row measured, against its limits. */
function measured(row: ThresholdState | undefined): string {
  if (row?.value == null) return "";
  return `; ${row.signal} ${Math.round(row.value)} ms (degraded past ${row.degraded}, red past ${row.red})`;
}

/** The worst of a job's class and a threshold row, as a check. */
function progressCheck(
  id: string,
  what: string,
  report: HealthReport | null,
  job: string,
  signal: string,
  served: boolean,
): DoctorCheck {
  if (!served) return check(id, "skip", "no webhook source is served");
  if (report === null) return check(id, "skip", "the hub has not run");
  const classOf = report.jobs.find((one) => one.id === job)?.class ?? "stale";
  const row = rowOf(report, signal);
  return check(
    id,
    worseStatus(statusOf(classOf), statusOf(row?.class ?? "green")),
    `${what}: the job ${job} is ${classOf}${measured(row)}`,
  );
}

function subscriptionsCheck(report: HealthReport | null): DoctorCheck {
  const id = "hub:subscriptions";
  if (report === null) return check(id, "skip", "the hub has not run");
  const { held, wakeups, cursorsExpired } = report.changes;
  const calls =
    Object.entries(held)
      .map(([kind, count]) => `${count} ${kind}`)
      .join(", ") || "none";
  const row = rowOf(report, "change-feed-wake");
  return check(
    id,
    statusOf(row?.class ?? "green"),
    `change feed calls held: ${calls}; in the last hour ${wakeups} wake-up(s) and ${cursorsExpired} expired cursor(s)`,
  );
}

/**
 * The checks when `health.json` is there but cannot be read: the record
 * fails with its reason, each sink that is set fails since nothing shows
 * it was reached, and the rest cannot be told.
 */
function unreadableChecks(
  reason: string,
  observability: typeof NO_OBSERVABILITY,
): DoctorCheck[] {
  const fix =
    "remove the file; the running hub writes it again within a minute";
  const unknown = `cannot tell: ${reason}`;
  return [
    check("hub:health", "fail", reason, fix),
    ...(["collector", "monitor"] as const).map((sink) =>
      observability[sink] === null
        ? check(`hub:${sink}`, "skip", `no observability.${sink} is set`)
        : check(`hub:${sink}`, "fail", unknown, fix),
    ),
    ...["hub:sweep", "hub:subscriptions", "hub:delivery-applied"].map((id) =>
      check(id, "warn", unknown),
    ),
  ];
}

/** Every check of what the hub observed, for the settings `settings`. */
export function observeDoctorChecks(
  settings: HubSettings,
  now: number,
): DoctorCheck[] {
  const observability = settings.observability ?? NO_OBSERVABILITY;
  const running = readServeRecord(settings.database) !== null;
  const record = readHealthRecord(settings.database);
  if (!record.ok) return unreadableChecks(record.failure.reason, observability);
  const report = record.value?.report ?? null;
  const served =
    settings.webhookSources.github !== null ||
    settings.webhookSources.linear !== null;
  return [
    healthCheck(report, running, now),
    sinkCheck("collector", observability.collector !== null, report, running),
    sinkCheck("monitor", observability.monitor !== null, report, running),
    progressCheck(
      "hub:sweep",
      "the reconciliation sweep",
      report,
      SWEEP_JOB,
      `late:${SWEEP_JOB}`,
      served,
    ),
    subscriptionsCheck(report),
    progressCheck(
      "hub:delivery-applied",
      "applying admitted deliveries",
      report,
      APPLY_JOB,
      "apply-lag",
      served,
    ),
  ];
}
