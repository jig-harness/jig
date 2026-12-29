/**
 * A launch row's recorded exit, read again for the walls it never recorded:
 * the exits of many rows in chunks (`launchExitRows`), so the dispatcher's
 * account walls (`accounts.ts`) and `jig worker`'s count of the same
 * launches (`worker/leases.ts`) read one record's exit alike and never
 * disagree about a launch that ended unrecorded.
 */
import type { Database } from "bun:sqlite";
import type { LaunchRow } from "./launch-identity.ts";
import { exitOf } from "./launches.ts";
import { stateRoot } from "../receipts.ts";
import { existingStateDb } from "./state.ts";

/**
 * Every row's recorded exit among `ids`, read in chunks so none exceeds the
 * query's parameters.
 */
export function launchExitRows(
  db: Database,
  ids: readonly string[],
): Array<Pick<LaunchRow, "id" | "exit">> {
  const rows: Array<Pick<LaunchRow, "id" | "exit">> = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    rows.push(
      ...(db
        .query(
          `SELECT id, exit FROM launches WHERE exit IS NOT NULL AND id IN (${chunk.map(() => "?").join(",")})`,
        )
        .all(...chunk) as Array<Pick<LaunchRow, "id" | "exit">>),
    );
  }
  return rows;
}

/** The ids among `ids` whose exit says the account's wall could not be recorded. */
export function unrecordedWalls(ids: string[], root = stateRoot()): string[] {
  const db = existingStateDb(root);
  if (db === null || ids.length === 0) return [];
  const found: string[] = [];
  for (const r of launchExitRows(db, ids))
    if (exitOf(r)?.wallUnrecorded === true) found.push(r.id);
  return found;
}
