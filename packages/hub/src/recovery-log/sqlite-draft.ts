import type { Database } from "bun:sqlite";
import { existsSync, linkSync, renameSync, rmSync } from "node:fs";
import { noteChanging, noteFile, RecoveryLogFault } from "./sqlite-place.ts";

/** Move everything that a draft holds into its main file, which alone is linked
 * into place. SQLite also does this when the draft closes, but says nothing when
 * it fails there, as on a full disk. */
export function settleDraft(db: Database, draft: string) {
  const moved = db
    .query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)")
    .get();
  if (moved?.busy !== 0) throw new RecoveryLogFault("log-busy", draft);
}

/** Give a settled draft its name. Unlike a rename, a link never replaces a file
 * that exists. A log that holds `changes` is refused without its note, so that
 * is on the disk before the link, and nothing after it needs more room. The
 * caller flushes the directory. */
export function placeDraft(draft: string, path: string, changes: number) {
  if (changes > 0) noteChanging(draft, changes);
  try {
    linkSync(draft, path);
  } catch (error) {
    if (existsSync(path)) throw new RecoveryLogFault("log-exists", path, error);
    throw error;
  }
  if (changes > 0) renameSync(noteFile(draft), noteFile(path));
  rmSync(draft);
}

/** Remove what a draft that was not finished left. */
export function dropDraft(draft: string) {
  for (const suffix of ["", "-journal", "-wal", "-shm", "-note", "-note.next"])
    rmSync(draft + suffix, { force: true });
}
