// Scope: files that are on the disk, and not only in memory, before the
// writer goes on. A crash or a power cut leaves the earlier file or the new
// one, whole. That holds only when the folder is flushed after the rename too.
import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/** How everything unfinished in the harness's folder is named. */
export const STAGING = ".staging-";

/** Flushes one file or folder. Windows flushes no folder, and no file that is open for reading only. */
export function syncPath(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Replaces `path` whole; `replaced` is called as soon as the new text is in force. */
export function writeDurably(
  path: string,
  text: string,
  replaced: () => void = () => undefined,
): void {
  const next = join(
    dirname(path),
    `${STAGING}${basename(path)}-${process.pid}`,
  );
  // What an earlier process with this number left there, a link included.
  rmSync(next, { force: true });
  const fd = openSync(next, "wx", 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(next, path);
  replaced();
  syncPath(dirname(path));
}

export function removeDurably(path: string): void {
  rmSync(path, { force: true });
  syncPath(dirname(path));
}
