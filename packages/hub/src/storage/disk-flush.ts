// Scope: waiting for the disk without holding up the thread that serves pages.
import {
  closeSync,
  constants,
  fsync as fsyncFile,
  openSync,
  realpathSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { promisify } from "node:util";
import { observeWait } from "../adapters/loop-stalls.ts";

const fsync = promisify(fsyncFile);

/** The one call that waits for the disk. A test puts a slow or a broken disk
 * in its place, and tells the files apart by their path. */
export const disk = {
  flush: ({ file }: { readonly file: number; readonly path: string }) =>
    fsync(file),
};

/** The commit stands in the file, and nobody knows whether it is on the disk.
 * Linux reports a failed flush once and then forgets it, so a later flush that
 * succeeds proves nothing: whoever meets this error stops writing. */
export class UnflushedCommit extends Error {
  constructor(path: string, cause: unknown) {
    super(`A commit was not flushed: ${path}`, { cause });
    this.name = "UnflushedCommit";
  }
}

/** SQLite keeps the log beside the file itself, not beside a link to it. */
export const walPath = (databasePath: string) =>
  `${realpathSync(databasePath)}-wal`;

/** Flushes the write-ahead log of an open database. With `synchronous=NORMAL`
 * SQLite writes what it writes with FULL, in the same order, and leaves out
 * only the flush of this file after each commit. A commit followed by `flush`
 * is therefore as durable as one with FULL. The database must stay open, so
 * that SQLite goes on using this very file. */
export function walFlusher(databasePath: string) {
  const path = walPath(databasePath);
  let file: number | undefined;
  return {
    async flush(wait: string) {
      try {
        // SQLite holds no lock on this file that closing it could release.
        const opened = file ?? openSync(path, "r");
        file = opened;
        await observeWait(wait, () => disk.flush({ file: opened, path }));
      } catch (error) {
        throw new UnflushedCommit(path, error);
      }
    },
    close() {
      if (file !== undefined) closeSync(file);
      file = undefined;
    },
  };
}

/** Overwrite the start of a file and wait until that is on the disk. */
export async function overwriteFlushed(
  path: string,
  text: string,
  wait: string,
) {
  const file = await open(path, constants.O_RDWR | constants.O_CREAT, 0o600);
  try {
    await file.write(text, 0);
    await observeWait(wait, () => disk.flush({ file: file.fd, path }));
  } finally {
    await file.close();
  }
}
