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

/** Write as much beside each path as a start may need there, wait for the
 * disks, and take all of it away again. All of it stands at the same time, also
 * during `meanwhile`, because the paths can share one disk. Free space alone
 * says nothing of a quota or a broken disk. A start moves the write-ahead log
 * into the file, which can grow by it. What a kill leaves here is written over
 * the next time. */
export function requireRoomFor(
  [path, ...others]: readonly string[],
  meanwhile: () => void = () => undefined,
): void {
  if (path === undefined) {
    meanwhile();
    return;
  }
  const log = statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  const filler = `${path}-room`;
  rmSync(filler, { force: true });
  const file = openSync(filler, "wx", 0o600);
  try {
    try {
      const block = Buffer.alloc(MIB, "room");
      for (let left = log + ROOM_BYTES; left > 0; )
        left -= writeSync(file, block, 0, Math.min(left, MIB));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    requireRoomFor(others, meanwhile);
  } finally {
    rmSync(filler, { force: true });
  }
}
