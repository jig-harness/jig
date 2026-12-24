// Scope: private copies of a database file and its write-ahead log, made by
// plain reads. SQLite isn't used on the originals, since even a reader of a
// write-ahead log may make files beside it.
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  openSync,
  readSync,
  rmSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const PARTS = ["", "-wal"] as const;
const TRIES = 4;
const RETRY_MS = 200;

function digest(path: string): string {
  if (!existsSync(path)) return "none";
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(1024 * 1024);
  const file = openSync(path, "r");
  try {
    for (;;) {
      const read = readSync(file, chunk);
      if (read === 0) return hash.digest("hex");
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    closeSync(file);
  }
}

/** The digests of a database file and its write-ahead log. */
export const digests = (path: string): string =>
  PARTS.map((part) => digest(path + part)).join(" ");

/** Copy both files as they stood at one moment, and return their digests, or
 * nothing when a program kept writing to them. */
export async function copyStill(
  path: string,
  target: string,
  /** Runs between the copy and its check, for a test of a file in use. */
  copiedOnce: () => void = () => undefined,
): Promise<string | undefined> {
  for (let attempt = 1; ; attempt++) {
    for (const part of PARTS) {
      rmSync(target + part, { force: true });
      if (!existsSync(path + part)) continue;
      // The mode comes with a copy, and the original may be read-only.
      copyFileSync(path + part, target + part);
      chmodSync(target + part, 0o600);
    }
    copiedOnce();
    const copied = digests(target);
    // What was read first is compared last, so a change in between shows.
    if (copied === digests(path)) return copied;
    if (attempt === TRIES) return undefined;
    await sleep(RETRY_MS * attempt);
  }
}
