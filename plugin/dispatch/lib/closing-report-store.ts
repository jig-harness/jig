/**
 * Where a run's closing report (`shared/closing-report.ts`) is kept. The
 * launch record keeps it whole beside the result, in the `report` column,
 * with who wrote it and when, so the tick and the steward read it while the
 * record lives; each later report that passes the check replaces it, and
 * none touches the result. The outcome log's `ended` row for the record
 * carries its `concluded`, `question`, `suggested_next`, `cause` and who
 * wrote it (`by`), and, with a question, its framed `decision`, so the log
 * keeps a run's conclusion after the record expires; `cause` and `by` are
 * columns too (`report_by`), which the dashboard filters on. A run that
 * ended without a report has `by: none`. A report recorded after the row
 * was written refreshes the row's fields and any failed result's class in
 * the same transaction.
 */
import { isMapping } from "../../shared/config-layers.ts";
import {
  type ClosingReport,
  type GateFailure,
  isClosingReport,
  REPORT_WRITERS,
  type ReportCause,
  type ReportWriter,
  type SuggestedNext,
} from "../../shared/closing-report.ts";
import type { ParkedDecision } from "../../shared/decisions/park.ts";
import { Defect, swallow } from "../../shared/errors.ts";
import { currentIso } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import { readFramedResult } from "./framed-result.ts";
import type { LaunchRow } from "./launches.ts";
import { endedNext, readNext } from "./next-owner.ts";
import { sessionResultClass } from "./session-result-class.ts";
import { rowResult, type SessionResult } from "./session-result-types.ts";
import { testLockNote } from "./test-lock-note.ts";
import { readWaitFor } from "../../shared/pickup-wait-for.ts";
import { inTransaction, stateDb } from "./state.ts";

/** A report as the launch record keeps it. */
export interface KeptReport {
  report: ClosingReport;
  by: ReportWriter;
  /** When it was recorded. */
  at: string;
}

/** What an `ended` row carries of its record's report. */
export interface ReportFields {
  /** Who wrote the report; `none` when the run left none. Absent on rows written before reports were kept. */
  by?: ReportWriter;
  concluded?: string;
  question?: string;
  /** With `question`, the decision the report framed for it. */
  decision?: ParkedDecision;
  suggested_next?: SuggestedNext;
  cause?: ReportCause;
  gate_failure?: GateFailure;
}

/** The fields of `ReportFields`, which a refreshed row replaces. */
const FIELDS = [
  "by",
  "concluded",
  "question",
  "decision",
  "suggested_next",
  "cause",
  "gate_failure",
] as const;

/** A kept report as a reader takes it; `null` for none, or one that does not read. */
export function readKeptReport(
  json: string | null | undefined,
): KeptReport | null {
  if (json == null) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (err) {
    swallow(err, "a closing report kept with a launch record does not read");
    return null;
  }
  return isMapping(value) &&
    isClosingReport(value.report) &&
    (REPORT_WRITERS as readonly unknown[]).includes(value.by) &&
    typeof value.at === "string"
    ? { report: value.report, by: value.by as ReportWriter, at: value.at }
    : null;
}

/** An `ended` row's report fields: the report's own, or `by: none` without one. */
export function reportFields(
  kept: KeptReport | null | undefined,
): ReportFields {
  if (kept == null) return { by: "none" };
  const { report } = kept;
  return {
    by: kept.by,
    concluded: report.concluded,
    ...(report.question === undefined ? {} : { question: report.question }),
    ...(report.question === undefined || report.decision === undefined
      ? {}
      : { decision: report.decision }),
    suggested_next: report.suggested_next,
    ...(report.cause === undefined ? {} : { cause: report.cause }),
    ...(report.gate_failure === undefined
      ? {}
      : { gate_failure: report.gate_failure }),
  };
}

/**
 * Keep `report` on record `id`, replacing any earlier report, and refresh
 * the record's `ended` row when it is already written; false when there is
 * no such record. The result is never changed.
 */
export function recordReport(
  id: string,
  report: ClosingReport,
  by: ReportWriter,
  root = stateRoot(),
  at = currentIso(),
): boolean {
  const db = stateDb(root);
  const kept: KeptReport = { report, by, at };
  return inTransaction(db, () => {
    const done = db
      .query("UPDATE launches SET report = ? WHERE id = ?")
      .run(JSON.stringify(kept), id);
    if (done.changes !== 1) return false;
    refreshEnded(db, id, kept);
    return true;
  });
}

/**
 * Keep `report` on record `id` only while it holds none, as the wrapper
 * records what it observed and the steward a cause: neither replaces a
 * report the run's own writer recorded. `missing` when there is no such
 * record, `reported` when it already holds one.
 */
export function recordReportIfNone(
  id: string,
  report: ClosingReport,
  by: ReportWriter,
  root = stateRoot(),
): "recorded" | "reported" | "missing" {
  const db = stateDb(root);
  const kept: KeptReport = { report, by, at: currentIso() };
  return inTransaction(db, () => {
    const done = db
      .query("UPDATE launches SET report = ? WHERE id = ? AND report IS NULL")
      .run(JSON.stringify(kept), id);
    if (done.changes === 1) {
      refreshEnded(db, id, kept);
      return "recorded" as const;
    }
    const row = db.query("SELECT 1 FROM launches WHERE id = ?").get(id);
    return row === null ? ("missing" as const) : ("reported" as const);
  });
}

/** Record `id`'s ended row as the log keeps it, to be rewritten; `null` before it is written. */
export function storedEndedRow(
  db: ReturnType<typeof stateDb>,
  id: string,
): Record<string, unknown> | null {
  const stored = db
    .query("SELECT row FROM log WHERE key = ?")
    .get(`ended ${id}`) as { row: string } | null;
  const row: unknown = stored === null ? null : JSON.parse(stored.row);
  return isMapping(row) && row.kind === "ended" ? row : null;
}

/** An ended row already written takes the report's fields, and is exported again. */
function refreshEnded(
  db: ReturnType<typeof stateDb>,
  id: string,
  kept: KeptReport,
): void {
  const row = storedEndedRow(db, id);
  if (row === null) return;
  for (const field of FIELDS) delete row[field];
  const fields = reportFields(kept);
  Object.assign(row, fields);
  refreshEndedResult(db, id, row, "failed");
  db.query(
    "UPDATE log SET seq = (SELECT MAX(seq) + 1 FROM log), cause = ?, report_by = ?, bucket = ?, reason = ?, row = ? WHERE key = ?",
  ).run(
    fields.cause ?? null,
    fields.by ?? null,
    String(row.class),
    String(row.reason),
    JSON.stringify(row),
    `ended ${id}`,
  );
}

/** Refresh an ended row when a result arrives after the tick logged it. */
export function refreshEndedAfterResult(
  db: ReturnType<typeof stateDb>,
  id: string,
): void {
  const row = storedEndedRow(db, id);
  if (row !== null && refreshEndedResult(db, id, row))
    db.query(
      "UPDATE log SET seq = (SELECT MAX(seq) + 1 FROM log), bucket = ?, reason = ?, row = ? WHERE key = ?",
    ).run(
      String(row.class),
      String(row.reason),
      JSON.stringify(row),
      `ended ${id}`,
    );
}

/** Refresh an ended session's classification when its result or report changes. */
function refreshEndedResult(
  db: ReturnType<typeof stateDb>,
  id: string,
  row: Record<string, unknown>,
  only?: SessionResult,
): boolean {
  if (row.stage !== "pickup" && row.stage !== "followup") return false;
  const stored = db
    .query("SELECT * FROM launches WHERE id = ?")
    .get(id) as LaunchRow;
  const result = rowResult(stored);
  if (result === null || (only !== undefined && result !== only)) return false;
  const exit: unknown = stored.exit === null ? null : JSON.parse(stored.exit);
  const framed = readFramedResult(stored.result_decision) ?? undefined;
  const placed = sessionResultClass(
    result,
    isMapping(exit) ? exit.said : undefined,
    readWaitFor(stored.result_wait),
    framed,
    readKeptReport(stored.report)?.report,
    stored.refusal != null,
  );
  if (placed === null) throw new Defect("a recorded result must classify");
  const wait = testLockNote(JSON.parse(stored.record), undefined, true);
  const reason = wait === null ? placed.reason : `${placed.reason}; ${wait}`;
  row.class = placed.class;
  row.reason = reason;
  row.next = endedNext(row.stage, {
    result,
    next: readNext(stored.result_next),
    framed,
    class: placed.class,
    reason,
  });
  return true;
}
