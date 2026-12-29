/**
 * Giving a SQLite database's free pages back to the disk after its rows are
 * removed. Removing rows frees pages inside the file without shrinking it;
 * this returns them in bounded steps once the file is in incremental vacuum
 * mode, and rebuilds the file once to enter that mode when much of it is
 * free.
 */
import type { Database } from "bun:sqlite";
import { swallow } from "../errors.ts";

/** Free pages below this many are left in the file. */
const RECLAIM_FLOOR_PAGES = 4096;
/** The most pages one call gives back in incremental mode. */
const RECLAIM_STEP_PAGES = 16_384;
/** SQLite's `auto_vacuum` value for incremental mode. */
const INCREMENTAL = 2;

/** The integer value of one pragma; 0 when it reads nothing. */
function pragmaNumber(db: Database, name: string): number {
  const row = db.query(`PRAGMA ${name}`).get() as Record<string, number> | null;
  return row === null ? 0 : (Object.values(row)[0] ?? 0);
}

/** Whether enough free pages remain that a later collection should retry reclamation. */
export function reclaimPending(db: Database): boolean {
  try {
    return pragmaNumber(db, "freelist_count") >= RECLAIM_FLOOR_PAGES;
  } catch (error) {
    swallow(error, "the database's free pages are checked again later");
    return false;
  }
}

/**
 * Give the database's free pages back to the disk. Best effort: a database
 * busy elsewhere keeps its pages until a later call, and `why` names what
 * keeps them in the error log.
 */
export function reclaimFreedSpace(
  db: Database,
  why = "the database keeps its free pages until a later call",
): boolean {
  try {
    const free = pragmaNumber(db, "freelist_count");
    if (free < RECLAIM_FLOOR_PAGES) return false;
    if (pragmaNumber(db, "auto_vacuum") === INCREMENTAL) {
      db.query(`PRAGMA incremental_vacuum(${RECLAIM_STEP_PAGES})`).all();
      return reclaimPending(db);
    }
    // Entering incremental mode rebuilds the file once; only worth it when
    // a quarter of the file is free.
    if (free * 4 < pragmaNumber(db, "page_count")) return false;
    db.run(`PRAGMA auto_vacuum = ${INCREMENTAL}`);
    db.run("VACUUM");
    return reclaimPending(db);
  } catch (error) {
    swallow(error, why);
    return true;
  }
}
