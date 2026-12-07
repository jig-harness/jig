/**
 * The running hub's last `health`, in `health.json` in its database
 * directory, mode 0600: written each time the hub refreshes it and after
 * each sink's attempt, and kept when the hub stops, so `jig doctor hub`
 * reads what the hub last saw (its sinks' results among it) without
 * calling it.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attempt, type Outcome } from "../../shared/outcome.ts";
import type { HealthReport } from "../core/health.ts";

/** The record's file name, in the database directory. */
const HEALTH_RECORD = "health.json";

export interface HealthRecord {
  readonly pid: number;
  readonly report: HealthReport;
}

function isHealthRecord(value: unknown): value is HealthRecord {
  if (typeof value !== "object" || value === null) return false;
  const report = (value as { report?: unknown }).report;
  return (
    typeof report === "object" &&
    report !== null &&
    typeof (report as { at?: unknown }).at === "number" &&
    Array.isArray((report as { jobs?: unknown }).jobs) &&
    Array.isArray((report as { thresholds?: unknown }).thresholds) &&
    Array.isArray((report as { sinks?: unknown }).sinks)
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

/** A JSON record a running hub wrote; null when there is none or it is not of its shape. */
export function readJsonRecord<T>(
  path: string,
  shaped: (value: unknown) => value is T,
): T | null {
  const text = attempt("absent", "", () => readFileSync(path, "utf8"));
  if (!text.ok) return null;
  const parsed = attempt("invalid", "", (): unknown => JSON.parse(text.value));
  return parsed.ok && shaped(parsed.value) ? parsed.value : null;
}

/** The record the hub last wrote; null when there is none or it does not parse. */
export function readHealthRecord(database: string): HealthRecord | null {
  return readJsonRecord(join(database, HEALTH_RECORD), isHealthRecord);
}
