/**
 * The health of the host's report queue to the hub: giving back the space
 * its trimming frees, and `jig doctor`'s check of a backlog that is too old
 * or too large.
 *
 * The outbox keeps receipts for the hub's receipt retention and other
 * records for 30 days, so its size is bounded by the enrolled repositories
 * times those periods. Trimming frees pages inside the file; the report call
 * gives them back to the disk after it sends (`reclaimFreedSpace`), in
 * bounded steps once the file is in incremental vacuum mode, and with one
 * rebuild of the file to enter that mode when much of it is free.
 */
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DoctorCheck } from "../../runtime/component.ts";
import { swallow } from "../../shared/errors.ts";
import { DAY_MS } from "../core/host-wire.ts";

/** The outbox's file in the dispatch state directory. */
export const REPORT_DATABASE = "hub-report.sqlite";

/** Free pages below this many are left in the file. */
const RECLAIM_FLOOR_PAGES = 4096;
/** The most pages one report call gives back in incremental mode. */
const RECLAIM_STEP_PAGES = 16_384;
/** SQLite's `auto_vacuum` value for incremental mode. */
const INCREMENTAL = 2;

function pragma(db: Database, name: string): number {
  const row = db.query(`PRAGMA ${name}`).get() as Record<string, number> | null;
  return row === null ? 0 : (Object.values(row)[0] ?? 0);
}

/**
 * Give the outbox's free pages back to the disk. Best effort: a database
 * busy elsewhere keeps its pages until a later call.
 */
export function reclaimFreedSpace(outbox: Database): void {
  try {
    const free = pragma(outbox, "freelist_count");
    if (free < RECLAIM_FLOOR_PAGES) return;
    if (pragma(outbox, "auto_vacuum") === INCREMENTAL) {
      outbox.query(`PRAGMA incremental_vacuum(${RECLAIM_STEP_PAGES})`).all();
      return;
    }
    // Entering incremental mode rebuilds the file once; only worth it when
    // a quarter of the file is free.
    if (free * 4 < pragma(outbox, "page_count")) return;
    outbox.run(`PRAGMA auto_vacuum = ${INCREMENTAL}`);
    outbox.run("VACUUM");
  } catch (error) {
    swallow(error, "the outbox keeps its free pages until a later report");
  }
}

/** Older than this, the oldest record waiting for the hub fails the check. */
export const BACKLOG_AGE_MS = DAY_MS;
/** More records than this waiting for the hub fail the check. */
const BACKLOG_RECORDS = 5_000;

/** Where the host's report queue stands, read without changing it. */
interface ReportBacklog {
  revision: number;
  acknowledgement: number;
  /** Numbered records the hub has not acknowledged. */
  numbered: number;
  /** Receipts waiting for a revision. */
  receipts: number;
  /** When the oldest record waiting for the hub was observed; null when none waits. */
  oldestAt: number | null;
  fileBytes: number;
}

function hasTable(db: Database, name: string): boolean {
  return (
    db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== null
  );
}

function count(db: Database, sql: string, ...args: number[]): number {
  const row = db.query(sql).get(...args) as { value: number | null } | null;
  return row?.value ?? 0;
}

function oldest(...times: (number | null)[]): number | null {
  const known = times.filter((time): time is number => time !== null);
  return known.length === 0 ? null : Math.min(...known);
}

/** The queue at `path`, or null when the host keeps none. */
function readReportBacklog(path: string): ReportBacklog | null {
  if (!existsSync(path)) return null;
  // Opened read-only by hand: the shared reader would migrate the outbox,
  // and a migration that indexes a large outbox has no place in a doctor run.
  const db = new Database(path, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 2000");
    if (!hasTable(db, "report_state")) return null;
    const state = db
      .query("SELECT revision, acknowledgement FROM report_state WHERE id = 1")
      .get() as { revision: number; acknowledgement: number } | null;
    if (state === null) return null;
    const { acknowledgement } = state;
    const waiting = hasTable(db, "report_receipts");
    const oldestAt = (sql: string, ...args: number[]) => {
      const row = db.query(sql).get(...args) as { value: number | null } | null;
      return row?.value ?? null;
    };
    return {
      revision: state.revision,
      acknowledgement,
      numbered: count(
        db,
        "SELECT count(*) AS value FROM report_records WHERE revision > ?",
        acknowledgement,
      ),
      receipts: waiting
        ? count(db, "SELECT count(*) AS value FROM report_receipts")
        : 0,
      oldestAt: oldest(
        oldestAt(
          "SELECT min(observed_at) AS value FROM report_records WHERE revision > ?",
          acknowledgement,
        ),
        waiting
          ? oldestAt("SELECT min(observed_at) AS value FROM report_receipts")
          : null,
      ),
      fileBytes: statSync(path).size,
    };
  } finally {
    db.close();
  }
}

function hours(ms: number): string {
  return `${Math.round(ms / 3_600_000)} h`;
}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1_048_576)} MiB`;
}

/** What the check says about `backlog` at `nowMs`. */
function describeBacklog(backlog: ReportBacklog, nowMs: number): DoctorCheck {
  const id = "dispatch:hub-report";
  const waiting = backlog.numbered + backlog.receipts;
  const age = backlog.oldestAt === null ? null : nowMs - backlog.oldestAt;
  const detail = [
    `the hub acknowledged revision ${backlog.acknowledgement} of ${backlog.revision} staged`,
    `${backlog.numbered} numbered records and ${backlog.receipts} receipts wait`,
    age === null
      ? "nothing waits"
      : `the oldest waiting record was observed ${hours(age)} ago`,
    `the outbox is ${megabytes(backlog.fileBytes)}`,
  ].join("; ");
  const tooOld = age !== null && age > BACKLOG_AGE_MS;
  const tooLarge = waiting > BACKLOG_RECORDS;
  if (!tooOld && !tooLarge) return { id, status: "pass", detail };
  return {
    id,
    status: "fail",
    detail: `the report queue to the hub is ${tooOld ? `older than ${hours(BACKLOG_AGE_MS)}` : `over ${BACKLOG_RECORDS} records`}: ${detail}`,
    fix: "Read the hubReport counts on the latest tick receipts (jig receipts dispatch): a drain that acknowledges less than it stages each tick needs the hub's answer times or page sizes looked at.",
  };
}

/**
 * `jig doctor`'s check of the report queue in the dispatch state directory
 * `root`, on a host whose machine file names a hub (`enrolled`).
 */
export function hubReportCheck(
  root: string,
  nowMs: number,
  enrolled: boolean,
): DoctorCheck {
  const id = "dispatch:hub-report";
  if (!enrolled)
    return {
      id,
      status: "skip",
      detail: "the machine file names no hub, so nothing reports to one",
    };
  try {
    const backlog = readReportBacklog(join(root, REPORT_DATABASE));
    return backlog === null
      ? {
          id,
          status: "skip",
          detail: "this host keeps no report queue to a hub",
        }
      : describeBacklog(backlog, nowMs);
  } catch (error) {
    return {
      id,
      status: "warn",
      detail: `the report queue could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
