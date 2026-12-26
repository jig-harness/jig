// Scope: waiting for the disk without holding up the thread that serves pages.
import {
  closeSync,
  constants,
  fsync as fsyncFile,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readSync,
  realpathSync,
  writeSync,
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

const rewriteBytes = 1024 * 1024;

/** What direct I/O reads and writes as one: every disk's sector fits in it. */
const DIRECT_BLOCK = 4096;

/** Memory that begins at a page, as direct I/O needs. */
const pagesOf = (bytes: number) =>
  Buffer.from(new WebAssembly.Memory({ initial: bytes / 65_536 }).buffer);

/** The file past the page cache. macOS has no such way to open one, and some
 * file systems of Linux refuse it; ext4, which needs it here, does not. */
function openDirect(path: string): number | undefined {
  if (!constants.O_DIRECT) return undefined;
  try {
    return openSync(path, constants.O_RDWR | constants.O_DIRECT);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EINVAL") return undefined;
    throw error;
  }
}

/** Fill these bytes from the file. A read can stop early, also before an error. */
function readAll(file: number, bytes: Buffer, at: number, path: string) {
  for (let done = 0; done < bytes.length; ) {
    const read = readSync(file, bytes, done, bytes.length - done, at + done);
    if (read === 0) throw new UnflushedCommit(path, "The file ended early");
    done += read;
  }
}

function writeAll(file: number, bytes: Buffer, at: number) {
  for (let done = 0; done < bytes.length; )
    done += writeSync(file, bytes, done, bytes.length - done, at + done);
}

/** Make everything that a file reads as now durable. After a flush that failed,
 * Linux still answers reads with what was written and never writes it again, so
 * whoever goes on after it builds on bytes that a power cut takes away. Written
 * once more, they reach the disk with this flush.
 *
 * Through the page cache that is not enough on ext4: a block that the failed
 * flush was the first to write stays marked as never written, and reads as zeros
 * after a power cut. So this writes past the cache, which takes whole blocks,
 * and reads each from the disk again. The bytes stay the same, so a cut in
 * between leaves nothing worse than zeros behind the end, which end a log of
 * SQLite as the end of the file does. Nothing else may write meanwhile. */
export function rewriteFlushed(path: string) {
  const file = openSync(path, "r+");
  let direct: number | undefined;
  try {
    direct = openDirect(path);
    const { size } = fstatSync(file);
    const bytes = pagesOf(rewriteBytes);
    const stored = pagesOf(rewriteBytes);
    for (let at = 0; at < size; at += rewriteBytes) {
      const length = Math.min(rewriteBytes, size - at);
      readAll(file, bytes.subarray(0, length), at, path);
      if (direct === undefined) {
        writeAll(file, bytes.subarray(0, length), at);
        continue;
      }
      const end = Math.ceil(length / DIRECT_BLOCK) * DIRECT_BLOCK;
      const blocks = bytes.subarray(0, end).fill(0, length);
      writeAll(direct, blocks, at);
      readAll(direct, stored.subarray(0, end), at, path);
      if (!blocks.equals(stored.subarray(0, end)))
        throw new UnflushedCommit(path, "The disk holds other bytes");
    }
    if (direct !== undefined) ftruncateSync(file, size);
    fsyncSync(file);
  } finally {
    if (direct !== undefined) closeSync(direct);
    closeSync(file);
  }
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
