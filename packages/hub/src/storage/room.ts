// Scope: whether a disk takes the first writes of a start.
import {
  closeSync,
  fsyncSync,
  openSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";

const MIB = 1024 * 1024;

/** What a start writes at most beside the write-ahead log that it moves. */
export const ROOM_BYTES = 8 * MIB;

/** Write as much beside `path` as a start may need there, wait for the disk and
 * take it away again. Free space alone says nothing of a quota or a broken
 * disk. A start moves the write-ahead log into the file, which can grow by it.
 * What a kill leaves here is written over the next time. */
export function requireRoomFor(path: string): void {
  const log = statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  const filler = `${path}-room`;
  rmSync(filler, { force: true });
  const file = openSync(filler, "wx", 0o600);
  try {
    const block = Buffer.alloc(MIB, "room");
    for (let left = log + ROOM_BYTES; left > 0; )
      left -= writeSync(file, block, 0, Math.min(left, MIB));
    fsyncSync(file);
  } finally {
    try {
      closeSync(file);
    } finally {
      rmSync(filler, { force: true });
    }
  }
}
