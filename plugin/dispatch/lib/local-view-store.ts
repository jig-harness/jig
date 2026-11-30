/**
 * The local view in the state database (`local_view`, one row): what the
 * local loop last read of this host (`local-view.ts`). Each applying run of
 * the loop replaces it; the dashboard's `GET /state` and `jig dispatch line
 * --json` read it beside the tick's line. No tick reads it: the act phase
 * reads the gauges again under the act lock, whatever the view says.
 */
import { isMapping } from "../../shared/config-layers.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { isTime } from "../../shared/time-guards.ts";
import { stateRoot } from "../receipts.ts";
import type { LocalView } from "./dashboard-contract.ts";
import { readOnlyStateDb, stateDb } from "./state.ts";

/** Whether `value`'s gauges were read at a time. */
function hasLoad(value: Record<string, unknown>): boolean {
  return isMapping(value.load) && isTime(value.load.readAt);
}

/** Whether `value` holds its runs, sessions and wakes, and what it woke with when. */
function hasLists(value: Record<string, unknown>): boolean {
  return (
    [value.runs, value.sessions, value.wakes].every(Array.isArray) &&
    isMapping(value.woke) &&
    Object.values(value.woke).every(isTime)
  );
}

/** Whether `value` reads as a local view this plugin wrote. */
function isLocalView(value: unknown): value is LocalView {
  return (
    isMapping(value) &&
    value.version === 1 &&
    isTime(value.readAt) &&
    typeof value.intervalMs === "number" &&
    hasLoad(value) &&
    hasLists(value)
  );
}

/** Replace the stored view with `view`. */
export function writeLocalView(
  view: LocalView,
  root = stateRoot(),
): Outcome<void, "unwritten"> {
  return attempt("unwritten", "the local view was not written", () => {
    stateDb(root)
      .query(
        `INSERT INTO local_view (id, read_at, view) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET read_at = excluded.read_at, view = excluded.view`,
      )
      .run(view.readAt, JSON.stringify(view));
  });
}

/** The view's text, parsed; `null` when it is not a view this plugin reads, which the next run writes again. */
function parsed(text: string): LocalView | null {
  const value = attempt("unreadable", "not JSON", () => JSON.parse(text));
  return value.ok && isLocalView(value.value) ? value.value : null;
}

/**
 * The stored view, read through a read-only connection, as the line is: a
 * reader beside the loop never migrates the database or takes its write
 * lock. `null` before the loop wrote one, on a schema before the table,
 * and for a row this plugin does not read.
 */
export function readLocalView(
  root = stateRoot(),
): Outcome<LocalView | null, "unreadable"> {
  const opened = readOnlyStateDb(root);
  if (!opened.ok)
    return failed(
      "unreadable",
      `the local view cannot be read: ${opened.failure.reason}`,
    );
  if (opened.value === null) return ok(null);
  const { db } = opened.value;
  const row = attempt("unreadable", "the local view cannot be read", () => {
    try {
      const table = db
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("local_view");
      if (table === null) return null;
      return (
        (db.query("SELECT view FROM local_view WHERE id = 1").get() as {
          view: string;
        } | null) ?? null
      );
    } finally {
      db.close();
    }
  });
  if (!row.ok) return row;
  return ok(row.value === null ? null : parsed(row.value.view));
}

/** The view the loop's previous run wrote, through the loop's own connection; `null` when there is none it reads. */
export function previousLocalView(root = stateRoot()): LocalView | null {
  const row = stateDb(root)
    .query("SELECT view FROM local_view WHERE id = 1")
    .get() as { view: string } | null;
  return row === null ? null : parsed(row.view);
}
