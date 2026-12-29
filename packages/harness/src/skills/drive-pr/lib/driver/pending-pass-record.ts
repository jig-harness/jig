import type { OwnedCgroup } from "./pass-cgroup.ts";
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
  ownedCgroup: s.optional(
    s.object({
      mode: s.literal("scope"),
      entered: s.boolean(),
      path: s.optional(s.string()),
      fault: s.optional(s.string()),
      pending: s.optional(s.boolean()),
    }),
  ),
  active: s.optional(s.boolean()),
  seq: s.optional(s.integer({ minimum: 1 })),
  reason: s.string(),
});

export type PendingPassRecord = Infer<typeof RECORD>;
type Fb = PendingPassRecord | "unreadable" | null;
const BAD_PASS = "the retained pass identity is unreadable";
let writeSeq = 0;

/**
 * A lock-detail write can fail while the lock row itself remains readable.
 * Keep an adjacent, token-bound witness for that narrow case: a later driver
 * must recheck the pass rather than treating the now-stale row as ordinary.
 */
function fallbackPath(stateDir: string, token: string): string {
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
    }
    return true;
  } catch (error) {
    for (const l of held) removeFallbackPendingPass(l, `.${process.pid}.tmp`);
    swallow(error, "the fallback pass recheck could not be recorded");
    return false;
  }
}

/** The fallback witness for this exact stale acquisition, if it is sound. */
export function fallbackPendingPass(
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
  suffix = "",
): void {
  if (lock.nonce === undefined) return;
  try {
    unlinkSync(fallbackPath(lock.stateDir, lock.nonce) + suffix);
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
    cgroup?: string;
    cgroupNamespace?: string;
    ownedCgroup?: OwnedCgroup;
    syncOwnedCgroup?: () => void;
  },
  reason = "a pass was running when its driver stopped",
  active = false,
): boolean {
  pass.syncOwnedCgroup?.();
  const stateDir = held[0]?.stateDir;
  if (held.length !== 2 || stateDir === undefined) return false;
  const namespace = linuxPidNamespace();
  const record: PendingPassRecord = {
    token: pass.token,
    reason,
    ...(pass.pgid === undefined ? {} : { pgid: pass.pgid }),
    ...(pass.start === undefined ? {} : { start: pass.start }),
    ...(pass.ancestors === undefined ? {} : { ancestors: pass.ancestors }),
    ...(pass.cgroup === undefined ? {} : { cgroup: pass.cgroup }),
    ...(pass.cgroupNamespace === undefined
      ? {}
      : { cgroupNamespace: pass.cgroupNamespace }),
    ...(pass.ownedCgroup ? { ownedCgroup: pass.ownedCgroup } : {}),
    ...(active ? { active: true } : {}),
    seq: ++writeSeq,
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
    if (recorded) {
      for (const l of held) removeFallbackPendingPass(l);
      return true;
    }
  } catch (error) {
    swallow(error, "the pass recheck could not be recorded against its locks");
  }
  // The database row can stay readable after an UPDATE failure (for example,
  // a transient SQLite write failure). In that case this token-bound file is
  // the durable fail-closed barrier that acquisition checks below.
  return writeFallback(held, record);
}

/** Drop the record of a pass that was witnessed gone after all. */
export function forgetPendingPass(held: readonly DriveLock[]): void {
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
}

/** Recheck in the original host and PID namespace; only a clean scan permits replacement. */
const fbOf = (r: LockRow, d?: string) =>
  d ? fallbackPendingPass({ stateDir: d, nonce: r.token }) : null;
function resolvePasses(row: LockRow, fb: Fb = null) {
  const db = pendingPassOf(row);
  if (db === "unreadable" || fb === "unreadable") return "unreadable" as const;
  if (!db || !fb) return db ? [db] : fb ? [fb] : [];
  return db.token === fb.token && db.seq && fb.seq && db.seq !== fb.seq
    ? [fb.seq > db.seq ? fb : db]
    : [fb, db];
}
export async function pendingPassFault(
  row: LockRow,
  fb: Fb = null,
  dir?: string,
): Promise<string | null> {
  const all = resolvePasses(row, fb ?? fbOf(row, dir));
  if (all === "unreadable") return BAD_PASS;
  const [a, b] = all;
  if (!a) return null;
  return (await faultOne(row, a)) ?? (b ? faultOne(row, b) : null);
}
async function faultOne(row: LockRow, pass: PendingPassRecord) {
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

export function pendingPassMeta(r: LockRow, dir?: string) {
  const p = resolvePasses(r, fbOf(r, dir));
  if (p === "unreadable") return { reason: BAD_PASS, active: false };
  const active = p.length > 0 && p.every((x) => x.active);
  return { reason: p[0]?.reason ?? null, active };
}
export async function observedPendingPassClear(r: LockRow | null, dir: string) {
  const m = r ? pendingPassMeta(r, dir) : null;
  if (!r || !m?.reason) return true;
  return m.active && (await pendingPassFault(r, null, dir)) === null;
}
