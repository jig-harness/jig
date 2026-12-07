/**
 * The running hub's last `health`, in `health.json` in its database
 * directory, mode 0600: written each time the hub refreshes it and after
 * each sink's attempt, and kept when the hub stops, so `jig doctor hub`
 * reads what the hub last saw (its sinks' results among it) without
 * calling it.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errnoCode } from "../../shared/errors.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { HealthReport } from "../core/health.ts";

/** The record's file name, in the database directory. */
const HEALTH_RECORD = "health.json";

export interface HealthRecord {
  readonly pid: number;
  readonly report: HealthReport;
}

/** An array whose every entry is an object: `null` and scalars fail doctor's reads. */
const objectRows = (list: unknown): boolean =>
  Array.isArray(list) &&
  list.every((row) => typeof row === "object" && row !== null);

/** The change-feed summary doctor reads: a held-calls mapping and two counts. */
function isChangeSummary(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const { held, wakeups, cursorsExpired } = value as {
    held?: unknown;
    wakeups?: unknown;
    cursorsExpired?: unknown;
  };
  return (
    typeof held === "object" &&
    held !== null &&
    typeof wakeups === "number" &&
    typeof cursorsExpired === "number"
  );
}

/** A health report a reader can consume: a positive finite `at`, a string overall class, object rows and the change summary. */
function isReportShape(report: unknown): boolean {
  if (typeof report !== "object" || report === null) return false;
  const held = report as {
    at?: unknown;
    class?: unknown;
    jobs?: unknown;
    thresholds?: unknown;
    sinks?: unknown;
    changes?: unknown;
  };
  const scalar =
    typeof held.at === "number" &&
    Number.isFinite(held.at) &&
    held.at > 0 &&
    typeof held.class === "string";
  return (
    scalar &&
    objectRows(held.jobs) &&
    objectRows(held.thresholds) &&
    objectRows(held.sinks) &&
    isChangeSummary(held.changes)
  );
}

function isHealthRecord(value: unknown): value is HealthRecord {
  if (typeof value !== "object" || value === null) return false;
  const { pid, report } = value as { pid?: unknown; report?: unknown };
  return (
    typeof pid === "number" && Number.isFinite(pid) && isReportShape(report)
  );
}

/** Writes the record whole: to a temporary file, then into place. */
export function writeHealthRecord(
  database: string,
  report: HealthReport,
): Outcome<void, "unavailable"> {
  const path = join(database, HEALTH_RECORD);
  const record: HealthRecord = { pid: process.pid, report };
  return attempt("unavailable", `cannot write ${path}`, () => {
    writeFileSync(`${path}.tmp`, JSON.stringify(record), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  });
}

/**
 * A JSON record a running hub wrote: null when there is none (no such
 * file), and a failure, with its reason, when it cannot be read or is not
 * of its shape.
 */
export function readJsonRecord<T>(
  path: string,
  shaped: (value: unknown) => value is T,
): Outcome<T | null, "unreadable" | "invalid"> {
  const text = attempt("unreadable", `cannot read ${path}`, () =>
    readFileSync(path, "utf8"),
  );
  if (!text.ok)
    return errnoCode(text.failure.cause) === "ENOENT" ? ok(null) : text;
  const parsed = attempt("invalid", `${path} is not JSON`, (): unknown =>
    JSON.parse(text.value),
  );
  if (!parsed.ok) return parsed;
  return shaped(parsed.value)
    ? ok(parsed.value)
    : failed("invalid", `${path} does not hold the record it should`);
}

/** The record the hub last wrote: null when there is none, a failure when it cannot be read. */
export function readHealthRecord(
  database: string,
): Outcome<HealthRecord | null, "unreadable" | "invalid"> {
  return readJsonRecord(join(database, HEALTH_RECORD), isHealthRecord);
}
