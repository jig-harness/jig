import type { Database } from "bun:sqlite";
import { existsSync, linkSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  announcedChange,
  identity,
  noteChanged,
  noteChanging,
  noteFile,
  RecoveryLogFault,
  syncDirectory,
} from "./sqlite-place.ts";

/** Move everything that a draft holds into its main file, which alone is linked
 * into place. SQLite also does this when the draft closes, but says nothing when
 * it fails there, as on a full disk. */
export function settleDraft(db: Database, draft: string) {
  const moved = db
    .query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)")
    .get();
  if (moved?.busy !== 0) throw new RecoveryLogFault("log-busy", draft);
}

/** Link a file to a name that no other file has. Unlike a rename, a link never
 * replaces one. */
function linkNew(from: string, to: string, path: string) {
  try {
    linkSync(from, to);
  } catch (error) {
    if (existsSync(to)) throw new RecoveryLogFault("log-exists", path, error);
    throw error;
  }
}

/** Give a settled draft its name. A log that holds `changes` is refused without
 * its note, so the note is there first, and nothing after the log's own link
 * needs room. Whoever links the note alone makes this log, and may remove it
 * again. A kill in between leaves only the note, which is refused by its name.
 * The caller flushes the directory. */
export function placeDraft(draft: string, path: string, changes: number) {
  if (changes === 0) linkNew(draft, path, path);
  else {
    noteChanging(draft, changes);
    linkNew(noteFile(draft), noteFile(path), path);
    try {
      syncDirectory(path);
      linkNew(draft, path, path);
    } catch (error) {
      rmSync(noteFile(path));
      throw error;
    }
  }
  dropDraft(draft);
}

/** Take the draft's name from a log that a kill left with both. To delete it
 * later would change the file's times, and the log would then be refused. That
 * change is announced first, like each one of the main file, so neither a kill
 * nor a full disk in the middle leaves a note that no longer fits. An announced
 * change that a kill cut off stays announced until a fold has flushed the file. */
export function dropDraftName(
  path: string,
  settledChanges: (path: string) => number | undefined,
) {
  if (statSync(path).nlink < 2) return;
  const file = identity(path);
  const drafts = readdirSync(dirname(path))
    .filter((name) => name.startsWith(`${basename(path)}-draft-`))
    .map((name) => join(dirname(path), name))
    .filter((name) => identity(name) === file);
  if (drafts.length === 0) return;
  const unfinished = announcedChange(path) !== undefined;
  noteChanging(path, settledChanges(path) ?? 0);
  for (const draft of drafts) rmSync(draft, { force: true });
  if (!unfinished) noteChanged(path);
}

/** Remove what a draft that was not finished left. */
export function dropDraft(draft: string) {
  for (const suffix of ["", "-journal", "-wal", "-shm", "-note", "-note.next"])
    rmSync(draft + suffix, { force: true });
}
