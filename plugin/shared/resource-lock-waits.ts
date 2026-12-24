/**
 * Where the resource lock lives and its portable wait announcements, free of
 * the lock's signal handling so a reader can import them without taking on
 * the lock's process-wide handlers. Older lock readers still read the identity.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeIdentity,
  legacyIdentity,
  ownIdentity,
  type ProcessIdentity,
} from "./liveness.ts";
import { currentIso } from "./time.ts";
import { swallow } from "./errors.ts";
import { isMapping } from "./config-layers.ts";

/** The most slots a lock has, and so the slots an exclusive holder takes. */
export const MAX_SLOTS = 64;

/** The largest `LOCK_RUN_COST` a holder may declare or record. */
export const MAX_RUN_COST = 4096;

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
 * The file's text, and when that same open file was last written, when it is
 * a regular file within the announcement bound; `null` otherwise. The open is nonblocking: a FIFO with no writer would
 * otherwise stall the synchronous open with nothing able to interrupt it.
 */
function readAnnouncement(
  path: string,
): { text: string; writtenNs: bigint } | null {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > MAX_ANNOUNCEMENT_BYTES) return null;
    const buffer = Buffer.alloc(MAX_ANNOUNCEMENT_BYTES);
    const read = readSync(fd, buffer, 0, MAX_ANNOUNCEMENT_BYTES, 0);
    return {
      text: buffer.toString("utf8", 0, read),
      writtenNs: stat.mtimeNs,
    };
  } finally {
    closeSync(fd);
  }
}

/** Read identity, optional workspace and optional run cost from a bounded, nonblocking metadata file. */
export function readLockMetadata(path: string): {
  identity: ProcessIdentity;
  workspace: string | null;
  since: string | null;
  runCost: number | null;
  /** When the file these values were read from was last written, in nanoseconds. */
  writtenNs: bigint;
} | null {
  const announcement = readAnnouncement(path);
  if (announcement === null) return null;
  let data: unknown;
  try {
    data = JSON.parse(announcement.text);
  } catch (error) {
    swallow(error, "the lock metadata was not valid JSON");
    return null;
  }
  const identity = decodeIdentity(data);
  if (identity === null || !isMapping(data)) return null;
  const runCost =
    typeof data.runCost === "number" &&
    Number.isFinite(data.runCost) &&
    data.runCost > 0 &&
    data.runCost <= MAX_RUN_COST
      ? data.runCost
      : null;
  return {
    identity,
    workspace:
      typeof data.workspace === "string" && data.workspace
        ? data.workspace
        : null,
    since: typeof data.since === "string" ? data.since : null,
    runCost,
    writtenNs: announcement.writtenNs,
  };
}

/** The metadata file that stands beside `path` while a holder keeps it. */
export const holderFile = (path: string) => `${path}.holder`;

/** One publication of the lock at `path`: when it was published, and a key no other publication shares. */
function publication(path: string): { publishedNs: bigint; key: string } {
  const stat = lstatSync(path, { bigint: true });
  const owner = stat.isSymbolicLink() ? readlinkSync(path) : "";
  return {
    publishedNs: stat.mtimeNs,
    key: `${stat.dev} ${stat.ino} ${stat.mtimeNs} ${owner}`,
  };
}

/**
 * The holder metadata recorded beside `path` when it names `pid`, is no older
 * than `path` itself, and `path` stayed the same publication while it was
 * read; otherwise the pid alone, as an earlier holder wrote it. A slot that
 * changes hands meanwhile never lends one holder's record to another. `read`
 * is replaceable so a test can change the lock during the read.
 */
export function recordedHolder(
  path: string,
  pid: string,
  read = readLockMetadata,
): ProcessIdentity & { workspace: string | null; runCost: number | null } {
  try {
    const before = publication(path);
    const data = read(holderFile(path));
    if (
      data !== null &&
      String(data.identity.pid) === pid &&
      data.writtenNs >= before.publishedNs &&
      publication(path).key === before.key
    )
      return {
        ...data.identity,
        workspace: data.workspace,
        runCost: data.runCost,
      };
  } catch (error) {
    swallow(error, "no holder recorded beside the lock; its pid decides");
  }
  return { ...legacyIdentity(Number(pid)), workspace: null, runCost: null };
}

/** Remove a file beside a lock, best effort: a failure leaves a stray file and never keeps a lock held. */
export function discardFile(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch (error) {
    swallow(error, "a file beside the lock was left behind");
  }
}

/** Record this holder's identity and optional run cost beside `lock`. */
export function recordHolder(lock: string, runCost?: number): void {
  const staged = `${lock}.holder.${process.pid}.${crypto.randomUUID()}`;
  try {
    writeFileSync(staged, encodeLockHolder(runCost), { flag: "wx" });
    renameSync(staged, holderFile(lock));
  } catch (error) {
    swallow(error, "the holder's identity is not recorded; its pid decides");
    discardFile(staged);
  }
}

/** The process identity, working directory, and optional run cost recorded beside a held lock. */
function encodeLockHolder(runCost?: number): string {
  return JSON.stringify({
    ...ownIdentity(),
    workspace: process.cwd(),
    ...(runCost === undefined ? {} : { runCost }),
  });
}

/** The process identity and working directory are captured before waiting. */
export function encodeLockWait(): string {
  return JSON.stringify({
    ...ownIdentity(),
    workspace: process.cwd(),
    since: currentIso(),
  });
}
