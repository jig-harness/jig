/**
 * Short-lived per-profile exclusive lock file under a claimed provider
 * directory, serializing concurrent launches on the same account.
 *
 * Uses atomic temp-file + `linkSync` publication with a unique per-acquisition
 * token and process identity (`shared/liveness.ts`). Lock and guard files are
 * read through a single open file descriptor (`O_NOFOLLOW | O_NONBLOCK` +
 * `fstatSync`) so file type, modification time and payload always come from
 * the same inode. A lock is stale when its recorded holder is provably dead;
 * age alone breaks only a lock whose holder cannot be judged, so a live holder
 * that stalls past the age never has its lock evicted under it.
 * Release and stale-lock eviction serialize removals under a
 * per-generation guard file (`<lock>.unlink.<hash>`) carrying its own holder
 * identity, and every filesystem edge returns an `Outcome`.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { errnoCode, swallow } from "../../shared/errors.ts";
import { isRecord } from "../../shared/guards.ts";
import {
  decodeIdentity,
  isAliveSync,
  lockIdentity,
} from "../../shared/liveness.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import { resolveSafePinTarget } from "./provider-transcripts.ts";

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_POLL_MS = 25;
const LOCK_STALE_MS = 60_000;
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

type LockOutcome<T> = Outcome<T, "plugin">;

interface RegularLockFile {
  text: string;
  mtimeMs: number;
}

function fail(reason: string, cause?: unknown): LockOutcome<never> {
  return failed("plugin", reason, cause);
}

function lockContents(token: string): string {
  return `${JSON.stringify({ token, holder: lockIdentity() })}\n`;
}

function generationGuardPath(lockPath: string, text: string): string {
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  return `${lockPath}.unlink.${hash}`;
}

function publishExclusiveLock(
  lockPath: string,
  lockRel: string,
  content: string,
): LockOutcome<void> {
  const tmp = join(
    dirname(lockPath),
    `.${basename(lockPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    const created = attempt(
      "plugin",
      `${lockRel} in the claimed profile could not be prepared`,
      () => writeFileSync(tmp, content, { mode: 0o600 }),
    );
    if (!created.ok) return created;
    return attempt(
      "plugin",
      `${lockRel} in the claimed profile could not be created`,
      () => linkSync(tmp, lockPath),
    );
  } finally {
    try {
      rmSync(tmp, { force: true });
    } catch (error) {
      swallow(error, "temporary profile lock file could not be removed");
    }
  }
}

function openNoFollow(path: string, rel: string): LockOutcome<number | null> {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  if (noFollow === 0) {
    const stat = attempt(
      "plugin",
      `${rel} in the claimed profile could not be inspected`,
      () => lstatSync(path, { throwIfNoEntry: false }),
    );
    if (!stat.ok) return stat;
    if (stat.value === undefined) return ok(null);
    if (!stat.value.isFile())
      return fail(`${rel} in the claimed profile is not a regular file`);
  }
  const flags = constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0);
  const opened = attempt(
    "plugin",
    `${rel} in the claimed profile could not be opened`,
    () => openSync(path, flags),
  );
  if (opened.ok) return opened;
  const code = errnoCode(opened.failure.cause);
  if (code === "ENOENT") return ok(null);
  if (code === "ELOOP" || code === "EISDIR")
    return fail(
      `${rel} in the claimed profile is not a regular file`,
      opened.failure.cause,
    );
  return opened;
}

/** Read a lock or guard file atomically from one open fd so type, mtime and text match one inode. */
function readRegularFile(
  path: string,
  rel: string,
): LockOutcome<RegularLockFile | null> {
  const opened = openNoFollow(path, rel);
  if (!opened.ok) return opened;
  if (opened.value === null) return ok(null);
  const fd = opened.value;
  try {
    const stat = attempt(
      "plugin",
      `${rel} in the claimed profile could not be inspected`,
      () => fstatSync(fd),
    );
    if (!stat.ok) return stat;
    if (!stat.value.isFile())
      return fail(`${rel} in the claimed profile is not a regular file`);
    const read = attempt(
      "plugin",
      `${rel} in the claimed profile could not be read`,
      () => readFileSync(fd, "utf8"),
    );
    if (!read.ok) return read;
    return ok({ text: read.value, mtimeMs: stat.value.mtimeMs });
  } finally {
    try {
      closeSync(fd);
    } catch (error) {
      swallow(error, `${rel} descriptor could not be closed`);
    }
  }
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch (error) {
    swallow(error, "profile lock payload did not parse as JSON");
    return null;
  }
}

function isLockStale(held: RegularLockFile): boolean {
  const parsed = parseJsonObject(held.text);
  const identity =
    parsed === null ? null : decodeIdentity(parsed.holder ?? null);
  if (identity !== null) {
    const verdict = isAliveSync(identity);
    // A holder this host can still see is never evicted, however old its lock
    // is: a paused or I/O-blocked provisioner resumes and writes after an
    // eviction, so age alone would let a second launch into the same critical
    // section. Age breaks a lock only when its holder cannot be judged (an
    // unreadable payload, another host, an unreadable process table).
    if (verdict.ok && verdict.value.state === "alive") return false;
    if (verdict.ok && verdict.value.state === "dead") return true;
  }
  return currentMs() - held.mtimeMs > LOCK_STALE_MS;
}

function sweepStaleGuards(lockPath: string): void {
  const dir = dirname(lockPath);
  const prefix = `${basename(lockPath)}.unlink.`;
  const listed = attempt("plugin", "list lock guards", () => readdirSync(dir));
  if (!listed.ok) {
    swallow(listed.failure.cause, listed.failure.reason);
    return;
  }
  for (const name of listed.value) {
    if (!name.startsWith(prefix)) continue;
    const path = join(dir, name);
    const guard = readRegularFile(path, name);
    if (!guard.ok) {
      swallow(guard.failure.cause, guard.failure.reason);
      continue;
    }
    if (guard.value !== null && isLockStale(guard.value)) {
      try {
        unlinkSync(path);
      } catch (error) {
        swallow(error, "stale lock removal guard could not be unlinked");
      }
    }
  }
}

function evictStaleGuard(
  guardPath: string,
  guardRel: string,
): LockOutcome<void> {
  const guard = readRegularFile(guardPath, guardRel);
  if (!guard.ok) return guard;
  if (guard.value === null || !isLockStale(guard.value)) return ok(undefined);
  const removed = attempt(
    "plugin",
    `${guardRel} in the claimed profile could not be removed`,
    () => unlinkSync(guardPath),
  );
  if (!removed.ok && errnoCode(removed.failure.cause) !== "ENOENT")
    return removed;
  return ok(undefined);
}

function acquireRemovalGuard(
  guardPath: string,
  guardPayload: string,
): LockOutcome<boolean> {
  const guardRel = basename(guardPath);
  const guarded = publishExclusiveLock(guardPath, guardRel, guardPayload);
  if (guarded.ok) return ok(true);
  if (errnoCode(guarded.failure.cause) !== "EEXIST") return guarded;
  const cleared = evictStaleGuard(guardPath, guardRel);
  return cleared.ok ? ok(false) : cleared;
}

function unlinkIfUnchanged(
  lockPath: string,
  lockRel: string,
  expectedText: string,
  guardPath: string,
  guardPayload: string,
): LockOutcome<boolean> {
  const current = readRegularFile(lockPath, lockRel);
  if (!current.ok) return current;
  if (current.value === null || current.value.text !== expectedText)
    return ok(false);
  const guard = readRegularFile(guardPath, basename(guardPath));
  if (!guard.ok) return guard;
  if (guard.value?.text !== guardPayload) return ok(false);
  const removed = attempt(
    "plugin",
    `${lockRel} in the claimed profile could not be removed`,
    () => unlinkSync(lockPath),
  );
  if (!removed.ok && errnoCode(removed.failure.cause) !== "ENOENT")
    return removed;
  return ok(true);
}

function cleanupGuard(guardPath: string, guardPayload: string): void {
  const guard = readRegularFile(guardPath, basename(guardPath));
  if (!guard.ok) {
    swallow(guard.failure.cause, guard.failure.reason);
    return;
  }
  if (guard.value?.text !== guardPayload) return;
  try {
    unlinkSync(guardPath);
  } catch (error) {
    swallow(error, "lock removal guard could not be cleaned up");
  }
}

function removeExactLock(
  lockPath: string,
  lockRel: string,
  expectedText: string,
): LockOutcome<boolean> {
  const guardPath = generationGuardPath(lockPath, expectedText);
  const guardPayload = lockContents(randomBytes(12).toString("hex"));
  const guarded = acquireRemovalGuard(guardPath, guardPayload);
  if (!guarded.ok || !guarded.value) return guarded;
  try {
    return unlinkIfUnchanged(
      lockPath,
      lockRel,
      expectedText,
      guardPath,
      guardPayload,
    );
  } finally {
    cleanupGuard(guardPath, guardPayload);
  }
}

function tryResolveContention(
  lockPath: string,
  lockRel: string,
): LockOutcome<boolean> {
  const held = readRegularFile(lockPath, lockRel);
  if (!held.ok) return held;
  if (held.value === null) return ok(true);
  if (!isLockStale(held.value)) return ok(false);
  return removeExactLock(lockPath, lockRel, held.value.text);
}

/** Acquire an exclusive lock file `lockRel` beneath `root`, returning its owned releaser. */
export function acquireProfileLock(
  root: string,
  lockRel: string,
): LockOutcome<() => void> {
  const target = resolveSafePinTarget(root, lockRel);
  if (!target.ok) return fail(target.failure.reason, target.failure.cause);
  const lockPath = target.value;
  const payload = lockContents(randomBytes(12).toString("hex"));
  const deadline = currentMs() + LOCK_TIMEOUT_MS;

  while (true) {
    const published = publishExclusiveLock(lockPath, lockRel, payload);
    if (published.ok) {
      sweepStaleGuards(lockPath);
      return ok(() => {
        const released = removeExactLock(lockPath, lockRel, payload);
        if (!released.ok)
          swallow(released.failure.cause, released.failure.reason);
      });
    }
    if (errnoCode(published.failure.cause) !== "EEXIST") return published;
    const cleared = tryResolveContention(lockPath, lockRel);
    if (!cleared.ok) return cleared;
    if (cleared.value) continue;
    if (currentMs() >= deadline)
      return fail(
        `timed out waiting for ${lockRel} in the claimed profile`,
        published.failure.cause,
      );
    Atomics.wait(WAIT_BUFFER, 0, 0, LOCK_POLL_MS);
  }
}
