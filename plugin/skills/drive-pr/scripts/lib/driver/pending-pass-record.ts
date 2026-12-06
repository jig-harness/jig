import { describeTasks, pendingTasks } from "./pass-processes.ts";
/** Local evidence needed to recheck a stopped drive's retained locks. */
import { readlinkSync } from "node:fs";
import { swallow } from "../../../../../shared/errors.ts";
import { type Infer, matches, s } from "../../../../../shared/shapes.ts";
import { driveDb, inTransaction } from "../state/db.ts";
import { type LockRow, readLockRow } from "../state/lock.ts";
import { lockIdentity } from "../../../../../shared/liveness.ts";
import { samePidNamespace } from "../claim.ts";
import type { DriveLock } from "./locks.ts";

const RECORD = s.object({
  token: s.string(),
  pgid: s.optional(s.integer({ minimum: 1 })),
  start: s.optional(s.integer({ minimum: 0 })),
  ancestors: s.optional(s.array(s.integer({ minimum: 1 }))),
  namespace: s.optional(s.string()),
  reason: s.string(),
});

type PendingPassRecord = Infer<typeof RECORD>;

function linuxPidNamespace(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch (error) {
    swallow(error, "the current Linux PID namespace could not be read");
    return undefined;
  }
}

export function pendingPassOf(
  row: LockRow,
): PendingPassRecord | "unreadable" | null {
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

/** Update both exact acquisitions together, or preserve their existing records. */
export function rememberPendingPass(
  held: readonly DriveLock[],
  pass: {
    token: string;
    pgid: number | undefined;
    start: number | undefined;
    ancestors?: number[];
  },
  reason: string,
): boolean {
  const stateDir = held[0]?.stateDir;
  if (held.length !== 2 || stateDir === undefined) return false;
  const namespace = linuxPidNamespace();
  try {
    const drive = driveDb(stateDir);
    return inTransaction(drive.db, () => {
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
              pendingPass: { ...pass, reason, namespace },
            }),
            drive.clone,
            row.name,
            row.token,
          ],
        );
      }
      return true;
    });
  } catch (error) {
    swallow(error, "the pass recheck could not be recorded against its locks");
    return false;
  }
}

/** Recheck in the original host and PID namespace; only a clean scan permits replacement. */
export async function pendingPassFault(row: LockRow): Promise<string | null> {
  const pass = pendingPassOf(row);
  if (pass === null) return null;
  if (pass === "unreadable") return "the retained pass identity is unreadable";
  if (
    !samePidNamespace({
      host: row.host,
      hostId: row.host_id,
      platform: row.platform,
    })
  )
    return "only the original host and PID namespace can recheck the retained pass";
  const { bootId } = lockIdentity();
  if (bootId !== "" && row.boot_id !== "" && bootId !== row.boot_id)
    return null;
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

export function pendingPassReason(row: LockRow): string | null {
  const pass = pendingPassOf(row);
  return pass === "unreadable"
    ? "the retained pass identity is unreadable"
    : (pass?.reason ?? null);
}
