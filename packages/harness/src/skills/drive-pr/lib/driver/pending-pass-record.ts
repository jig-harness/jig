import { describeTasks, pendingTasks } from "./pass-processes.ts";
import { windowsRestartedSince } from "./pass-windows-tasks.ts";
/** Local evidence needed to recheck a stopped drive's retained locks. */
import {
  readFileSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";
import {
  type Infer,
  matches,
  s,
} from "../../../../../../../plugin/shared/shapes.ts";
import { driveDb, inTransaction } from "../state/db.ts";
import { type LockRow, readLockRow } from "../state/lock.ts";
import { lockIdentity } from "../../../../../../../plugin/shared/liveness.ts";
import { samePidNamespace } from "../claim.ts";
import type { DriveLock } from "./locks.ts";

const RECORD = s.object({
  token: s.string(),
  pgid: s.optional(s.integer({ minimum: 1 })),
  start: s.optional(s.integer({ minimum: 0 })),
  ancestors: s.optional(s.array(s.integer({ minimum: 1 }))),
  namespace: s.optional(s.string()),
  cgroup: s.optional(s.string()),
  cgroupNamespace: s.optional(s.string()),
  reason: s.string(),
  seq: s.optional(s.integer({ minimum: 1 })),
});

type PendingPassRecord = Infer<typeof RECORD>;

/** The reason of a record written before its pass started. */
export const RUNNING = "its driver ended while the pass was running";
/** Orders this driver's records; every record of one acquisition is its. */
let writes = 0;

/**
 * A lock-detail write can fail while the lock row itself remains readable.
 * Keep an adjacent, token-bound witness for that narrow case: a later driver
 * must recheck the pass rather than treating the now-stale row as ordinary.
 */
export function fallbackPath(stateDir: string, token: string): string {
  return join(stateDir, `pending-pass-${token}.json`);
}

function writeFallback(
  held: readonly DriveLock[],
  pass: PendingPassRecord,
): boolean {
  try {
    for (const lock of held) {
      if (lock.nonce === undefined) return false;
      const path = fallbackPath(lock.stateDir, lock.nonce);
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(pass), { mode: 0o600 });
      renameSync(temporary, path);
      // Read after publishing: a driver that takes the lock later finds the file.
      const row = readLockRow(driveDb(lock.stateDir), lock.name);
      if (row?.token !== lock.nonce) return false;
    }
    return true;
  } catch (error) {
    swallow(error, "the fallback pass recheck could not be recorded");
    return false;
  }
}

/** The fallback witness for this exact stale acquisition, if it is sound. */
function fallbackPendingPass(
  lock: Pick<DriveLock, "stateDir" | "nonce">,
): PendingPassRecord | "unreadable" | null {
  if (lock.nonce === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(fallbackPath(lock.stateDir, lock.nonce), "utf8"),
    );
    return matches(RECORD, parsed) ? parsed : "unreadable";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    swallow(error, "the fallback pass recheck could not be read");
    return "unreadable";
  }
}

/** Remove a fallback only after its pass was witnessed gone. */
export function removeFallbackPendingPass(
  lock: Pick<DriveLock, "stateDir" | "nonce">,
): void {
  if (lock.nonce === undefined) return;
  try {
    unlinkSync(fallbackPath(lock.stateDir, lock.nonce));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      swallow(error, "the fallback pass recheck could not be removed");
  }
}

function linuxPidNamespace(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch (error) {
    swallow(error, "the current Linux PID namespace could not be read");
    return undefined;
  }
}

function pendingPassOf(row: LockRow): PendingPassRecord | "unreadable" | null {
  if (row.detail === null) return null;
  try {
    const detail = JSON.parse(row.detail);
    if (
      detail === null ||
      typeof detail !== "object" ||
      !("pendingPass" in detail)
    )
      return null;
    return matches(RECORD, detail.pendingPass)
      ? detail.pendingPass
      : "unreadable";
  } catch (error) {
    swallow(error, "lock diagnostics do not read as JSON");
    return "unreadable";
  }
}

/** The later write of the row and its fallback; two that cannot be ordered are `"unreadable"`. */
function recordedPass(row: LockRow, stateDir: string) {
  const stored = pendingPassOf(row);
  const fallback = fallbackPendingPass({ stateDir, nonce: row.token });
  if (stored === null || fallback === null) return stored ?? fallback;
  if (stored === "unreadable" || fallback === "unreadable") return "unreadable";
  const lead = (stored.seq ?? NaN) - (fallback.seq ?? NaN);
  if (!lead) return "unreadable";
  return lead > 0 ? stored : fallback;
}

/** Update both exact acquisitions together, or preserve their existing records; `"lost"`: one is no longer this driver's. */
export function rememberPendingPass(
  held: readonly DriveLock[],
  pass: {
    token: string;
    pgid: number | undefined;
    start: number | undefined;
    ancestors?: number[];
    cgroup?: string;
    cgroupNamespace?: string;
  },
  reason: string,
): "recorded" | "lost" | "failed" {
  const stateDir = held[0]?.stateDir;
  if (held.length !== 2 || stateDir === undefined) return "failed";
  const namespace = linuxPidNamespace();
  const record: PendingPassRecord = {
    token: pass.token,
    reason,
    seq: ++writes,
    ...(pass.pgid === undefined ? {} : { pgid: pass.pgid }),
    ...(pass.start === undefined ? {} : { start: pass.start }),
    ...(pass.ancestors === undefined ? {} : { ancestors: pass.ancestors }),
    ...(pass.cgroup === undefined ? {} : { cgroup: pass.cgroup }),
    ...(pass.cgroupNamespace === undefined
      ? {}
      : { cgroupNamespace: pass.cgroupNamespace }),
    ...(namespace === undefined ? {} : { namespace }),
  };
  try {
    const drive = driveDb(stateDir);
    const recorded = inTransaction(drive.db, () => {
      const owned: LockRow[] = [];
      for (const lock of held) {
        const row = readLockRow(drive, lock.name);
        if (
          row === null ||
          row.token !== lock.nonce ||
          lock.stateDir !== stateDir
        )
          return false;
        owned.push(row);
      }
      for (const row of owned) {
        const detail = row.detail === null ? {} : JSON.parse(row.detail);
        drive.db.run(
          "UPDATE locks SET detail = ? WHERE clone = ? AND name = ? AND token = ?",
          [
            JSON.stringify({
              ...detail,
              pendingPass: record,
            }),
            drive.clone,
            row.name,
            row.token,
          ],
        );
      }
      return true;
    });
    if (recorded) for (const lock of held) removeFallbackPendingPass(lock);
    return recorded ? "recorded" : "lost";
  } catch (error) {
    swallow(error, "the pass recheck could not be recorded against its locks");
  }
  // The database row can stay readable after an UPDATE failure (for example,
  // a transient SQLite write failure). In that case this token-bound file is
  // the durable fail-closed barrier that acquisition checks below.
  return writeFallback(held, record) ? "recorded" : "failed";
}

/** Drop the record of a pass that was witnessed gone after all. */
export function forgetPendingPass(held: readonly DriveLock[]): null {
  for (const lock of held) {
    removeFallbackPendingPass(lock);
    try {
      const drive = driveDb(lock.stateDir);
      drive.db.run(
        "UPDATE locks SET detail = json_remove(detail, '$.pendingPass') WHERE clone = ? AND name = ? AND token = ?",
        [drive.clone, lock.name, lock.nonce ?? ""],
      );
    } catch (error) {
      swallow(error, "the settled pass stays recorded until its lock goes");
    }
  }
  return null;
}

/** Recheck in the original host and PID namespace; only a clean scan permits replacement. */
export async function pendingPassFault(
  row: LockRow,
  stateDir: string,
): Promise<string | null> {
  const pass = recordedPass(row, stateDir);
  if (pass === null) return null;
  if (
    !samePidNamespace({
      host: row.host,
      hostId: row.host_id,
      platform: row.platform,
    })
  )
    return "only the original host and PID namespace can recheck the retained pass";
  if (process.platform === "win32")
    return (await windowsRestartedSince(parseMs(row.renewed_at)))
      ? null
      : "a retained pass cannot be witnessed gone on Windows until the host has restarted";
  const { bootId } = lockIdentity();
  if (bootId !== "" && row.boot_id !== "" && bootId !== row.boot_id)
    return null;
  if (pass === "unreadable") return "the retained pass identity is unreadable";
  if (
    process.platform === "linux" &&
    (pass.namespace === undefined || pass.namespace !== linuxPidNamespace())
  )
    return "only the original Linux PID namespace can recheck the retained pass";
  const scan = await pendingTasks({
    ...pass,
    pgid: pass.pgid,
    start: pass.start,
  });
  if ("unknown" in scan) return scan.unknown;
  return scan.tasks.length === 0
    ? null
    : `the old pass still has processes: ${describeTasks(scan.tasks)
        .map((line) => line.trim())
        .join("; ")}`;
}

export function pendingPassReason(row: LockRow, dir: string): string | null {
  const pass = recordedPass(row, dir);
  return pass === "unreadable"
    ? "the retained pass identity is unreadable"
    : (pass?.reason ?? null);
}
