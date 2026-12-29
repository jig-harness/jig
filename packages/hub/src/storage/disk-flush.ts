// Scope: waiting for the disk without holding up the thread that serves pages.
import {
  closeSync,
  constants,
  fdatasyncSync,
  fsync as fsyncFile,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readSync,
  realpathSync,
  statfsSync,
  writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { promisify } from "node:util";
import { observeWait } from "../adapters/loop-stalls.ts";

const fsync = promisify(fsyncFile);

/** The calls that wait for the disk or ask it for its room. A test puts a slow,
 * a broken or a full disk in their place, and tells the files apart by their
 * path. */
export const disk = {
  flush: ({ file }: { readonly file: number; readonly path: string }) =>
    fsync(file),
  /** For a program of its own, which may wait on its thread. */
  settle: (file: number) => fdatasyncSync(file),
  /** The bytes that this account may still write in a folder. */
  free(folder: string) {
    const { bavail, bsize } = statfsSync(folder);
    return bavail * bsize;
  },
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

/** Linux keeps a file in memory in pieces of up to 2 MB, ext4 of up to 8 MB, and
 * a direct write drops each piece it touches whole. A smaller step would drop
 * bytes that are on no disk before they were read. */
const rewriteBytes = 8 * 1024 * 1024;

/** What direct I/O reads and writes as one. Linux takes disk sectors of up to
 * 64 KiB, and a direct write of less than a whole sector is refused. */
const DIRECT_BLOCK = 64 * 1024;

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

/** Whether the disk itself holds these bytes. A direct read first writes what
 * memory still has to write, and then asks the disk. It can go past the end of
 * the file, and stops there. */
function diskHolds(direct: number, bytes: Buffer, at: number, stored: Buffer) {
  const blocks = Math.ceil(bytes.length / DIRECT_BLOCK) * DIRECT_BLOCK;
  let done = 0;
  while (done < bytes.length) {
    const read = readSync(direct, stored, done, blocks - done, at + done);
    if (read === 0) return false;
    done += read;
  }
  return bytes.equals(stored.subarray(0, bytes.length));
}

/** Prove that a file which another program may have open is durable, and leave
 * it untouched when it is: a Hub that serves refuses a log that anybody else
 * wrote to. Only after a flush that failed does the disk hold other bytes. The
 * Hub that met this has stopped writing, and the file is written again. Where a
 * file cannot be read past the page cache this only flushes it. */
export function settleFlushed(path: string) {
  const file = openSync(path, "r");
  let direct: number | undefined;
  let isSettled = true;
  try {
    direct = openDirect(path);
    const { size } = fstatSync(file);
    const bytes = pagesOf(rewriteBytes);
    const stored = pagesOf(rewriteBytes);
    for (let at = 0; direct !== undefined && isSettled && at < size; ) {
      const piece = bytes.subarray(0, Math.min(rewriteBytes, size - at));
      readAll(file, piece, at, path);
      isSettled = diskHolds(direct, piece, at, stored);
      at += piece.length;
    }
    if (isSettled) fsyncSync(file);
  } finally {
    if (direct !== undefined) closeSync(direct);
    closeSync(file);
  }
  if (!isSettled) rewriteFlushed(path);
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
 * SQLite as the end of the file does. Nothing else may write meanwhile.
 *
 * SQLite may have read the log before, and folds what it found then. So bytes
 * that the system dropped from memory meanwhile end this with an error. */
export function rewriteFlushed(path: string) {
  const file = openSync(path, "r+");
  let direct: number | undefined;
  try {
    direct = openDirect(path);
    const { size } = fstatSync(file);
    const bytes = pagesOf(rewriteBytes);
    const stored = pagesOf(rewriteBytes);
    const known: ReturnType<typeof Bun.hash>[] = [];
    const read = (at: number) => {
      const piece = bytes.subarray(0, Math.min(rewriteBytes, size - at));
      readAll(file, piece, at, path);
      return Bun.hash(piece);
    };
    for (let at = 0; at < size; at += rewriteBytes) known.push(read(at));
    for (let at = 0; at < size; at += rewriteBytes) {
      const length = Math.min(rewriteBytes, size - at);
      if (read(at) !== known[at / rewriteBytes])
        throw new UnflushedCommit(path, "Memory no longer holds its bytes");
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
