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

/** Runs at each moment where another program can change the original, for a
 * test of a file in use. */
type WhileCopying = (moment: "found" | "copied", part?: string) => void;

function copyParts(path: string, target: string, moment?: WhileCopying) {
  for (const part of PARTS) {
    rmSync(target + part, { force: true });
    if (!existsSync(path + part)) continue;
    moment?.("found", part);
    copyFileSync(path + part, target + part);
    // The mode comes with a copy, and the original may be read-only.
    chmodSync(target + part, 0o600);
  }
  moment?.("copied");
}

function tryCopy(path: string, target: string, moment?: WhileCopying) {
  try {
    copyParts(path, target, moment);
    const copied = digests(target);
    // What was read first is compared last, so a change in between shows.
    return copied === digests(path) ? copied : undefined;
  } catch (error) {
    // A Hub took its write-ahead log away after it was found here.
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

/** Copy both files as they stood at one moment, and return their digests, or
 * nothing when a program kept writing to them. */
export async function copyStill(
  path: string,
  target: string,
  whileCopying?: WhileCopying,
): Promise<string | undefined> {
  for (let attempt = 1; ; attempt++) {
    const copied = tryCopy(path, target, whileCopying);
    if (copied !== undefined) return copied;
    if (attempt === TRIES) return undefined;
    await sleep(RETRY_MS * attempt);
  }
}
