/**
 * Short-lived per-profile exclusive lock file under a claimed provider
 * directory, serializing concurrent launches on the same account.
 *
 * Uses atomic temp-file + `linkSync` publication with a unique per-acquisition
 * token and process identity (`shared/liveness.ts`). Both release and
 * stale-lock eviction serialize removals under a per-generation guard file
 * (`<lock>.unlink.<hash>`) so concurrent contenders never delete a live
 * successor's lock, and every filesystem edge returns an `Outcome`.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  linkSync,
  lstatSync,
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
  const created = attempt(
    "plugin",
    `${lockRel} in the claimed profile could not be prepared`,
    () => writeFileSync(tmp, content, { mode: 0o600 }),
  );
  if (!created.ok) return created;
  const linked = attempt(
    "plugin",
    `${lockRel} in the claimed profile could not be created`,
    () => linkSync(tmp, lockPath),
  );
  try {
    rmSync(tmp, { force: true });
  } catch (error) {
    swallow(error, "temporary profile lock file could not be removed");
  }
  return linked;
}

function readRegularLock(
  lockPath: string,
  lockRel: string,
): LockOutcome<{ text: string; mtimeMs: number } | null> {
  const stat = attempt(
    "plugin",
    `${lockRel} in the claimed profile could not be inspected`,
    () => lstatSync(lockPath, { throwIfNoEntry: false }),
  );
  if (!stat.ok) return stat;
  if (stat.value === undefined) return ok(null);
  if (!stat.value.isFile())
    return fail(`${lockRel} in the claimed profile is not a regular file`);
  const read = attempt(
    "plugin",
    `${lockRel} in the claimed profile could not be read`,
    () => readFileSync(lockPath, "utf8"),
  );
  if (!read.ok)
    return errnoCode(read.failure.cause) === "ENOENT" ? ok(null) : read;
  return ok({ text: read.value, mtimeMs: stat.value.mtimeMs });
}

function isLockStale(held: { text: string; mtimeMs: number }): boolean {
  if (currentMs() - held.mtimeMs > LOCK_STALE_MS) return true;
  try {
    const parsed: unknown = JSON.parse(held.text);
    const identity = isRecord(parsed)
      ? decodeIdentity(parsed.holder ?? null)
      : null;
    if (identity !== null) {
      const verdict = isAliveSync(identity);
      if (verdict.ok && verdict.value.state === "dead") return true;
    }
  } catch (error) {
    swallow(error, "profile lock payload did not parse as JSON");
  }
  return false;
}

function readGuardToken(guardPath: string): string | null {
  const stat = attempt("plugin", "guard stat", () =>
    lstatSync(guardPath, { throwIfNoEntry: false }),
  );
  if (!stat.ok || stat.value === undefined || !stat.value.isFile()) return null;
  const read = attempt("plugin", "guard read", () =>
    readFileSync(guardPath, "utf8"),
  );
  return read.ok ? read.value : null;
}

function sweepStaleGuards(lockPath: string): void {
  const dir = dirname(lockPath);
  const prefix = `${basename(lockPath)}.unlink.`;
  const listed = attempt("plugin", "list lock guards", () => readdirSync(dir));
  if (!listed.ok) return;
  for (const name of listed.value) {
    if (!name.startsWith(prefix)) continue;
    const path = join(dir, name);
    const stat = attempt("plugin", "stat lock guard", () =>
      lstatSync(path, { throwIfNoEntry: false }),
    );
    if (
      stat.ok &&
      stat.value?.isFile() &&
      currentMs() - stat.value.mtimeMs > LOCK_STALE_MS
    ) {
      try {
        unlinkSync(path);
      } catch (error) {
        swallow(error, "stale lock removal guard could not be unlinked");
      }
    }
  }
}

function removeStaleGuard(guardPath: string): void {
  const stat = attempt("plugin", "guard stat", () =>
    lstatSync(guardPath, { throwIfNoEntry: false }),
  );
  if (
    stat.ok &&
    stat.value?.isFile() &&
    currentMs() - stat.value.mtimeMs > LOCK_STALE_MS
  ) {
    try {
      unlinkSync(guardPath);
    } catch (error) {
      swallow(error, "stale lock removal guard could not be unlinked");
    }
  }
}

function acquireRemovalGuard(
  guardPath: string,
  guardToken: string,
): LockOutcome<boolean> {
  const guarded = publishExclusiveLock(
    guardPath,
    basename(guardPath),
    guardToken,
  );
  if (guarded.ok) return ok(true);
  if (errnoCode(guarded.failure.cause) !== "EEXIST") return guarded;
  removeStaleGuard(guardPath);
  return ok(false);
}

function unlinkIfUnchanged(
  lockPath: string,
  lockRel: string,
  expectedText: string,
  guardPath: string,
  guardToken: string,
): LockOutcome<boolean> {
  const current = readRegularLock(lockPath, lockRel);
  if (!current.ok) return current;
  if (current.value === null || current.value.text !== expectedText)
    return ok(false);
  if (readGuardToken(guardPath) !== guardToken) return ok(false);
  const removed = attempt(
    "plugin",
    `${lockRel} in the claimed profile could not be removed`,
    () => unlinkSync(lockPath),
  );
  if (!removed.ok && errnoCode(removed.failure.cause) !== "ENOENT")
    return removed;
  return ok(true);
}

function removeExactLock(
  lockPath: string,
  lockRel: string,
  expectedText: string,
): LockOutcome<boolean> {
  const guardPath = generationGuardPath(lockPath, expectedText);
  const guardToken = randomBytes(12).toString("hex");
  const guarded = acquireRemovalGuard(guardPath, guardToken);
  if (!guarded.ok || !guarded.value) return guarded;
  try {
    return unlinkIfUnchanged(
      lockPath,
      lockRel,
      expectedText,
      guardPath,
      guardToken,
    );
  } finally {
    try {
      if (readGuardToken(guardPath) === guardToken) unlinkSync(guardPath);
    } catch (error) {
      swallow(error, "lock removal guard could not be cleaned up");
    }
  }
}

function tryResolveContention(
  lockPath: string,
  lockRel: string,
): LockOutcome<boolean> {
  const held = readRegularLock(lockPath, lockRel);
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
