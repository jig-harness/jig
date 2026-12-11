/**
 * Short-lived per-profile exclusive lock file under a claimed provider
 * directory, serializing concurrent launches on the same account.
 */
import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { swallow } from "../../shared/errors.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import { safePinTarget } from "./provider-transcripts.ts";

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_POLL_MS = 25;
const LOCK_STALE_MS = 60_000;
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isStaleLock(lockPath: string): boolean {
  const stat = attempt("plugin", "lock stat", () =>
    lstatSync(lockPath, { throwIfNoEntry: false }),
  );
  if (!stat.ok || stat.value === undefined) return false;
  if (currentMs() - stat.value.mtimeMs > LOCK_STALE_MS) return true;
  const text = attempt("plugin", "lock read", () =>
    readFileSync(lockPath, "utf8"),
  );
  if (!text.ok) return false;
  const pid = Number.parseInt(text.value.trim(), 10);
  return Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid);
}

/** Acquire an exclusive lock file `lockRel` beneath `root`, returning its releaser. */
export function acquireProfileLock(
  root: string,
  lockRel: string,
): Outcome<() => void, "plugin"> {
  const lockPath = safePinTarget(root, lockRel);
  if (lockPath === null)
    return failed(
      "plugin",
      `${lockRel} in the claimed profile is not a safe lock path`,
    );
  const deadline = currentMs() + LOCK_TIMEOUT_MS;
  while (true) {
    const opened = attempt(
      "plugin",
      `${lockRel} in the claimed profile could not be created`,
      () => {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          writeSync(fd, `${process.pid}\n`);
        } finally {
          closeSync(fd);
        }
      },
    );
    if (opened.ok)
      return ok(() => {
        try {
          rmSync(lockPath, { force: true });
        } catch (error) {
          swallow(error, "profile provisioning lock could not be removed");
        }
      });
    const code = (opened.failure.cause as NodeJS.ErrnoException | undefined)
      ?.code;
    if (code !== "EEXIST") return opened;
    if (isStaleLock(lockPath)) {
      rmSync(lockPath, { force: true });
      continue;
    }
    if (currentMs() >= deadline)
      return failed(
        "plugin",
        `timed out waiting for ${lockRel} in the claimed profile`,
        opened.failure.cause,
      );
    Atomics.wait(WAIT_BUFFER, 0, 0, LOCK_POLL_MS);
  }
}
