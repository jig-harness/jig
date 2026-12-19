/**
 * Where the resource lock lives and its portable wait announcements, free of
 * the lock's signal handling so a reader can import them without taking on
 * the lock's process-wide handlers. Older lock readers still read the identity.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeIdentity,
  ownIdentity,
  type ProcessIdentity,
} from "./liveness.ts";
import { currentIso } from "./time.ts";
import { swallow } from "./errors.ts";
import { isMapping } from "./config-layers.ts";

/** The most slots a lock has, and so the slots an exclusive holder takes. */
export const MAX_SLOTS = 64;

/**
 * Whether `candidate` names `lockName` itself (slot 0) or one of its numbered
 * slots (`<lockName>-slot-1` through `<lockName>-slot-63`, without leading
 * zeros).
 */
export function isLockSlotName(candidate: string, lockName: string): boolean {
  if (candidate === lockName) return true;
  const prefix = `${lockName}-slot-`;
  if (!candidate.startsWith(prefix)) return false;
  const suffix = candidate.slice(prefix.length);
  if (!/^[1-9][0-9]*$/.test(suffix)) return false;
  const slot = Number(suffix);
  return slot >= 1 && slot < MAX_SLOTS;
}

/** The lock's root and name as `env` sets them for a run: `LOCK_ROOT`, else the temporary directory; `LOCK_NAME`, else `heavy`. */
export function lockPlace(env: NodeJS.ProcessEnv = process.env): {
  root: string;
  name: string;
} {
  return {
    root: env.LOCK_ROOT || env.TMPDIR || tmpdir(),
    name: env.LOCK_NAME || "heavy",
  };
}

/** The lock file of the lock `name` under `root`, its name made safe for a file name. */
export function resourceLockPath(root: string, name: string): string {
  const safe = Array.from(new TextEncoder().encode(name), (b) =>
    /[A-Za-z0-9._-]/.test(String.fromCharCode(b))
      ? String.fromCharCode(b)
      : "_",
  ).join("");
  return join(root, `jig-lock.${safe}`);
}

/** An announcement is a few hundred bytes; a larger file is not one and is never read whole. */
const MAX_ANNOUNCEMENT_BYTES = 4096;

/**
 * The file's text when it is a regular file within the announcement bound;
 * `null` otherwise. The open is nonblocking: a FIFO with no writer would
 * otherwise stall the synchronous open with nothing able to interrupt it.
 */
function readAnnouncement(path: string): string | null {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_ANNOUNCEMENT_BYTES) return null;
    const buffer = Buffer.alloc(MAX_ANNOUNCEMENT_BYTES);
    const read = readSync(fd, buffer, 0, MAX_ANNOUNCEMENT_BYTES, 0);
    return buffer.toString("utf8", 0, read);
  } finally {
    closeSync(fd);
  }
}

/** Read identity and optional workspace from a bounded, nonblocking metadata file. */
export function readLockMetadata(path: string): {
  identity: ProcessIdentity;
  workspace: string | null;
  since: string | null;
} | null {
  const text = readAnnouncement(path);
  if (text === null) return null;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    swallow(error, "the lock metadata was not valid JSON");
    return null;
  }
  const identity = decodeIdentity(data);
  if (identity === null || !isMapping(data)) return null;
  return {
    identity,
    workspace:
      typeof data.workspace === "string" && data.workspace
        ? data.workspace
        : null,
    since: typeof data.since === "string" ? data.since : null,
  };
}

/** The process identity and working directory are captured before waiting. */
export function encodeLockWait(): string {
  return JSON.stringify({
    ...ownIdentity(),
    workspace: process.cwd(),
    since: currentIso(),
  });
}
