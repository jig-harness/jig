/** The local capacity read runs beside the server so a transcript scan cannot block its other routes. */
import { join } from "node:path";
import { ISO_SHAPE, REVIEW_STAGE } from "../../shared/capacity/snapshot.ts";
import { validateSnapshot } from "../../shared/capacity/validate.ts";
import { isRecord } from "../../shared/guards.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { parseMs } from "../../shared/time.ts";
import { CONCURRENCY_HOUR_MINUTES } from "./capacity-core.ts";
import { collectDispatchConsumption } from "./capacity-collect.ts";
import type { DispatchCost } from "./capacity-state.ts";
import { unreadPrinter } from "./capacity-unread.ts";
import {
  type DashboardCapacity,
  type DashboardConcurrencyHours,
  MAX_CONCURRENCY_BUCKETS,
} from "./dashboard-contract.ts";
import {
  causeText,
  diagnostic,
  failureDiagnostic,
} from "./runtime/process-diagnostic.ts";

const DAYS = 7;
const DEADLINE_MS = 20_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const REUSE_MS = 60_000;
const BUNFIG = join(import.meta.dir, "..", "..", "gc", "bunfig.toml");

export type CapacityReader = (
  nowMs: number,
) => Outcome<DashboardCapacity> | Promise<Outcome<DashboardCapacity>>;

const unavailable = (detail: string) =>
  failed(
    "capacity-unreadable",
    "the host's capacity records could not be read",
    detail,
  );

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isDispatchCost(value: unknown): value is DispatchCost {
  if (!isRecord(value) || !count(value.pricedRuns)) return false;
  return value.pricedRuns === 0
    ? value.costMicros === null
    : count(value.costMicros);
}

/** A bucket's start, as a moment: the shape the snapshot's times have, and a time it reads. */
function isMoment(value: unknown): value is string {
  return typeof value === "string" && ISO_SHAPE.test(value);
}

/** The instant a moment names, or `null` when its shape is right but the calendar has no such instant. */
function momentMs(value: string): number | null {
  const ms = parseMs(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * One bucket an hour at most, each with a time that reads and a count that is
 * a count: a series with no bucket, of finer buckets, of more than
 * `MAX_CONCURRENCY_BUCKETS`, of negative or fractional counts, or whose
 * buckets are not real instants one declared step apart in order, is not one
 * the page can draw.
 */
function isConcurrencyHours(
  value: unknown,
): value is DashboardConcurrencyHours {
  if (!isRecord(value)) return false;
  const { stepMinutes, buckets, complete } = value;
  if (typeof complete !== "boolean") return false;
  if (
    !count(stepMinutes) ||
    stepMinutes < CONCURRENCY_HOUR_MINUTES ||
    stepMinutes > 1440
  )
    return false;
  if (
    !Array.isArray(buckets) ||
    buckets.length === 0 ||
    buckets.length > MAX_CONCURRENCY_BUCKETS
  )
    return false;
  const step = stepMinutes * 60_000;
  let previous: number | null = null;
  for (const bucket of buckets) {
    if (!isRecord(bucket) || !isMoment(bucket.at) || !count(bucket.launches))
      return false;
    const at = momentMs(bucket.at);
    if (at === null || (previous !== null && at - previous !== step))
      return false;
    previous = at;
  }
  return true;
}

/** The answer the page reads, from what the collector printed; exported so a test can give it a series of its own. */
export function capacityAnswer(value: unknown): Outcome<DashboardCapacity> {
  if (!isRecord(value))
    return unavailable("the capacity collector returned no report");
  const report = validateSnapshot(value.snapshot);
  if (!report.ok) return unavailable(failureDiagnostic(report.failure));
  const { dispatchCost, concurrencyHours } = value;
  if (dispatchCost !== undefined && !isDispatchCost(dispatchCost))
    return unavailable(
      "the capacity collector returned invalid dispatch costs",
    );
  if (concurrencyHours !== undefined && !isConcurrencyHours(concurrencyHours))
    return unavailable(
      "the capacity collector returned an invalid hourly concurrency series",
    );
  const { schema, generatedAt, window, stages, workers, unread } = report.value;
  return ok({
    schema,
    generatedAt,
    window,
    // Interactive sessions can include a worker's session, so only
    // sessions attributed to a dispatcher launch represent top-level work.
    stages: stages.filter(
      (s) => s.stage !== "interactive" && s.stage !== REVIEW_STAGE,
    ),
    ...(workers === undefined ? {} : { workers }),
    ...(dispatchCost === undefined
      ? {}
      : {
          dispatchCost: {
            costMicros: dispatchCost.costMicros,
            pricedRuns: dispatchCost.pricedRuns,
          },
        }),
    ...(concurrencyHours === undefined ? {} : { concurrencyHours }),
    unread,
  });
}

async function readCapacity(
  root: string,
  nowMs: number,
  signal: AbortSignal,
): Promise<Outcome<DashboardCapacity>> {
  // The executable, startup config, state root and report window come from
  // the server. No request parameter can change what files the read touches.
  const started = attempt(
    "capacity-unreadable",
    "capacity could not start",
    () =>
      Bun.spawn({
        cmd: [
          process.execPath,
          "--no-env-file",
          `--config=${BUNFIG}`,
          import.meta.path,
          root,
          String(nowMs),
        ],
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
        signal,
        timeout: DEADLINE_MS,
        killSignal: "SIGKILL",
        maxBuffer: MAX_OUTPUT_BYTES,
      }),
  );
  if (!started.ok) return unavailable(failureDiagnostic(started.failure));
  const child = started.value;
  try {
    const [stdout, exit] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    if (exit !== 0)
      return unavailable(
        `the capacity collector exited with ${child.signalCode ?? `code ${exit}`}`,
      );
    const decoded = attempt(
      "capacity-unreadable",
      "capacity did not read as JSON",
      () => JSON.parse(stdout) as unknown,
    );
    return decoded.ok
      ? capacityAnswer(decoded.value)
      : unavailable(failureDiagnostic(decoded.failure));
  } catch (error) {
    // The reason carries the redacted diagnostic; the cause keeps what was
    // thrown, which the server's failure log prints in full.
    return failed(
      "capacity-unreadable",
      `the host's capacity records could not be read: ${causeText(error)}`,
      error,
    );
  }
}

/** A server coalesces overlapping reads and briefly reuses the result in memory. */
export function localCapacityReader(
  root: string,
  signal: AbortSignal,
): CapacityReader {
  let latest:
    | { answer: Outcome<DashboardCapacity>; expires: number }
    | undefined;
  let pending: Promise<Outcome<DashboardCapacity>> | undefined;
  return (nowMs) => {
    if (latest !== undefined && performance.now() < latest.expires)
      return latest.answer;
    pending ??= readCapacity(root, nowMs, signal).then((answer) => {
      latest = { answer, expires: performance.now() + REUSE_MS };
      pending = undefined;
      return answer;
    });
    return pending;
  };
}

function runCollector(
  root: string | undefined,
  end: string | undefined,
): number {
  const print = (line: string) =>
    console.error(`jig dispatch dashboard capacity: ${diagnostic(line)}`);
  const nowMs = Number(end);
  if (root === undefined || !Number.isSafeInteger(nowMs)) {
    print("capacity needs a state directory and a report time");
    return 2;
  }
  const unread = unreadPrinter(print);
  const report = collectDispatchConsumption({
    root,
    nowMs,
    days: DAYS,
    onUnread: unread.onUnread,
  });
  unread.finish();
  if (!report.ok) {
    print(`${report.failure.code}: ${failureDiagnostic(report.failure)}`);
    return 1;
  }
  console.log(JSON.stringify(report.value));
  return 0;
}

if (import.meta.main)
  process.exitCode = runCollector(process.argv[2], process.argv[3]);
