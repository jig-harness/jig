import { procFile } from "./pass-ancestry.ts";
import { inspectOwnedCgroup } from "./pass-cgroup.ts";
import * as pp from "./pass-processes.ts";
import { driverRuntime } from "./runtime.ts";
import { windowsRestartedSince } from "./pass-windows-tasks.ts";
/** Local evidence needed to recheck a stopped drive's retained locks. */
import {
  readFileSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import * as tm from "../../../../../../../plugin/shared/time.ts";
import {
  type Infer,
  matches,
  s,
} from "../../../../../../../plugin/shared/shapes.ts";
import { dbPathFor, driveDb, inTransaction } from "../state/db.ts";
import { type LockRow, readLockRow } from "../state/lock.ts";
import { lockIdentity } from "../../../../../../../plugin/shared/liveness.ts";
import { parseDiagText, samePidNamespace } from "../claim.ts";
import type { DriveLock } from "./locks.ts";
import { passTimeoutSeconds } from "./settings.ts";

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
  uptimeSec: s.optional(s.integer({ minimum: 0 })),
  limitSec: s.optional(s.integer({ minimum: 0 })),
  reason: s.string(),
});

export type PendingPassRecord = Infer<typeof RECORD>;
type Fb = PendingPassRecord | "unreadable" | null;
const BAD_PASS = "the retained pass identity is unreadable";
let writeSeq = 0;
const bootUptime = () => {
  const r = procFile(process.env.DRIVE_PR_PROC_ROOT ?? "/proc", "uptime");
  const n = process.platform === "linux" ? Number(r?.split(/\s+/)[0]) : -1;
  return Number.isFinite(n) && n >= 0 ? n : uptime();
};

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
  pass: pp.PendingPass,
  reason = "a pass was running when its driver stopped",
  active = false,
): boolean {
  pass.syncOwnedCgroup?.();
  const sd = held[0]?.stateDir;
  if (held.length !== 2 || !sd || held[1]?.stateDir !== sd) return false;
  pass.uptimeSec ??= Math.floor(bootUptime());
  pass.limitSec ??= passTimeoutSeconds();
  const namespace = linuxPidNamespace();
  const { pgid, start, ancestors, cgroup } = pass;
  const opt = { pgid, start, ancestors, cgroup, namespace };
  const record: PendingPassRecord = {
    token: pass.token,
    reason,
    seq: ++writeSeq,
    uptimeSec: pass.uptimeSec,
    limitSec: pass.limitSec,
  };
  for (const [k, v] of Object.entries(opt))
    if (v !== undefined) Object.assign(record, { [k]: v });
  if (active) record.active = true;
  if (pass.cgroupNamespace) record.cgroupNamespace = pass.cgroupNamespace;
  if (pass.ownedCgroup) record.ownedCgroup = pass.ownedCgroup;
  try {
    const drive = driveDb(sd);
    const lost = inTransaction(drive.db, () => {
      const owned: LockRow[] = [];
      for (const lock of held) {
        const row = readLockRow(drive, lock.name);
        if (row === null || row.token !== lock.nonce) return lock;
        owned.push(row);
      }
      for (const row of owned) {
        const detail = row.detail === null ? {} : JSON.parse(row.detail);
        detail.pendingPass = record;
        drive.db.run(
          "UPDATE locks SET detail = ? WHERE clone = ? AND name = ? AND token = ?",
          [JSON.stringify(detail), drive.clone, row.name, row.token],
        );
      }
      return null;
    });
    if (!lost) {
      for (const l of held) removeFallbackPendingPass(l);
      return true;
    }
    if (driverRuntime.onTakeover) driverRuntime.onTakeover(lost);
    else driverRuntime.compromised ||= lost.what;
    return false;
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

type Ctx = {
  row: LockRow;
  up: number;
  s: boolean;
  boot: boolean;
  log: boolean;
  clr: boolean;
  pr: string;
};
const noted = new Set<string>();
const fbOf = (r: LockRow, d?: string) =>
  d ? fallbackPendingPass({ stateDir: d, nonce: r.token }) : null;
const placeOf = (r: LockRow, f: boolean, d = "") =>
  f ? fallbackPath(d, r.token) : `${r.name}${d && ` in ${dbPathFor(d)}`}`;
export const clearCmd = (pr: string) =>
  pr
    ? `run drives.ts --clear-lock ${pr} (same directory) only when that driver has ended or that computer is off`
    : "run drives.ts --clear-lock with the PR number (same directory) only when that driver has ended or that computer is off";
export const clearHint = (r: LockRow, s: boolean, fb = "") =>
  `pid ${r.pid} on ${r.host || (s ? "this host" : "another host")} since ${r.acquired_at}; ${clearCmd(/^pr-drive-(\d+)$/.exec(r.name)?.[1] ?? parseDiagText(r.detail ?? "")?.pr ?? fb)}`;
function resolvePasses(row: LockRow, fb: Fb = null) {
  const db = pendingPassOf(row);
  if (fb === "unreadable") return "fb" as const;
  if (db === "unreadable") return "db" as const;
  if (!db || !fb) return db ? [db] : fb ? [fb] : [];
  return db.token === fb.token && db.seq && fb.seq && db.seq !== fb.seq
    ? [fb.seq > db.seq ? fb : db]
    : [fb, db];
}
function expireOf(c: Ctx, p: PendingPassRecord, at: string, why: string) {
  if (c.clr) return null;
  const [lim, u, b] = [p.limitSec ?? 5400, p.uptimeSec, lockIdentity().bootId];
  if (u !== undefined && !(b && c.row.boot_id === b) && c.up < u) return null;
  if (lim === 0)
    return `${why} (record: ${at}; pass deadline disabled; ${clearHint(c.row, true, c.pr)}, or restart the host)`;
  const [win, now] = [lim + 600, tm.currentMs()];
  const ms = tm.parseMs(c.row.renewed_at) || tm.parseMs(c.row.acquired_at);
  const el = Number.isFinite(ms) ? Math.max(0, (now - ms) / 1000) : 0;
  const rem = u !== undefined ? Math.min(win, u + win - c.up) : win - el;
  if (rem > 0)
    return `${why} (record: ${at}; clears automatically at ${tm.isoFromMs(now + Math.ceil(rem) * 1000)})`;
  const msg = `drive.ts: uninspectable pass record at ${at} (${why}) passed its ${lim}s + 10m limit; proceeding.`;
  if (c.log && (!p.token || !noted.has(p.token))) console.error(msg);
  if (c.log && p.token) noted.add(p.token);
  return null;
}
const W =
  "a retained pass cannot be witnessed gone on Windows until the host has restarted";
const NS = "retained pass belongs to another Linux PID namespace on this boot";
const hostRebooted = (row: LockRow, bootId: string) =>
  process.platform === "win32"
    ? windowsRestartedSince(tm.parseMs(row.renewed_at))
    : bootId !== "" && row.boot_id !== "" && bootId !== row.boot_id;
const badPass = (
  all: string,
  at0: string,
  row: LockRow,
  s: boolean,
  pr: string,
) =>
  `${BAD_PASS} in ${at0}; check that no pass process is running and ${all === "fb" ? `remove ${at0} or ` : ""}${clearHint(row, s, pr)}${s ? ", or restart the host" : ""}`;
const sameNs = (p: Fb) =>
  !p || p === "unreadable" || p.namespace === linuxPidNamespace();
export function sameLockNs(row: LockRow, dir?: string): boolean {
  if (process.platform !== "linux") return true;
  const { bootId } = lockIdentity();
  if (bootId !== "" && row.boot_id !== "" && bootId !== row.boot_id)
    return true;
  const db = pendingPassOf(row);
  const fb = fbOf(row, dir);
  const known = [db, fb].filter((x): x is PendingPassRecord =>
    Boolean(x && x !== "unreadable"),
  );
  if (known.some((x) => !sameNs(x))) return false;
  if (!known.length && (db === "unreadable" || fb === "unreadable"))
    return false;
  return true;
}
function scopeBusy(p: PendingPassRecord, sameBoot: boolean, pr: string) {
  if (process.platform !== "linux") return null;
  const { ownedCgroup: g, cgroupNamespace: n } = p;
  const o = inspectOwnedCgroup(g, n, pp.currentCgroupNamespace());
  if ("pids" in o && o.pids.size) return `scope ${o.path} is not empty`;
  if (o.kind !== "unknown") return null;
  if (o.reason.includes("populated")) return o.reason;
  if (!sameBoot) return null;
  const where = g?.path ? `scope ${g.path}` : "pass scope";
  const retry = pr ? `drives.ts --clear-lock ${pr}` : "drives.ts --clear-lock";
  return `${where} cannot be read (${o.reason}); inspect it from a host or namespace that can read it and re-run ${retry}, or restart the host`;
}
export async function pendingPassFault(
  row: LockRow,
  fb: Fb = null,
  dir?: string,
  opt?: number | boolean | "clear",
  pr = "",
): Promise<string | null> {
  const rfb = fb ?? fbOf(row, dir);
  const all = resolvePasses(row, rfb);
  if (Array.isArray(all) && !all.length) return null;
  const { host, host_id: hostId, platform } = row;
  const s = samePidNamespace({ host, hostId, platform });
  const { bootId } = lockIdentity();
  if (s && (await hostRebooted(row, bootId))) return null;
  const at0 = placeOf(row, all === "fb", dir);
  if (typeof all === "string" && opt !== "clear")
    return badPass(all, at0, row, s, pr);
  const known = [pendingPassOf(row), rfb].filter((x): x is PendingPassRecord =>
    Boolean(x && x !== "unreadable"),
  );
  const up = typeof opt === "number" ? opt : bootUptime();
  const boot = s || !bootId || !row.boot_id || row.boot_id === bootId;
  const c: Ctx = {
    row,
    up,
    s,
    boot,
    log: opt === true,
    clr: opt === "clear",
    pr,
  };
  for (const x of typeof all === "string" ? known : all) {
    const f = await faultOne(c, x, placeOf(row, x === rfb, dir));
    if (f !== null) return f;
  }
  return null;
}
const clearRetry = (pr: string) =>
  pr ? `drives.ts --clear-lock ${pr}` : "drives.ts --clear-lock";
function clearForeign(c: Ctx, pass: PendingPassRecord) {
  if (process.platform !== "linux") return null;
  const seen = pp.visibleTokenTasks(pass.token);
  if ("unknown" in seen)
    return `${seen.unknown}; run ${clearRetry(c.pr)} where /proc is readable, or restart the host`;
  if (!seen.tasks.length) return null;
  const ts = pp.describeTasks(seen.tasks).map((l) => l.trim());
  return `its processes run here: ${ts.join("; ")}`;
}
function scanFault(
  c: Ctx,
  pass: PendingPassRecord,
  scan: pp.PendingScan,
  exp: (why: string) => string | null,
) {
  if ("unknown" in scan) {
    if (
      c.clr &&
      scan.uninspectable &&
      (process.platform === "linux" || pass.pgid !== undefined)
    )
      return `${scan.unknown}; inspect the pass processes and re-run ${clearRetry(c.pr)} once readable, or restart the host`;
    return scan.uninspectable ? exp(scan.unknown) : scan.unknown;
  }
  if (!scan.tasks.length) return null;
  const ts = pp.describeTasks(scan.tasks).map((l) => l.trim());
  return `the old pass still has processes: ${ts.join("; ")}`;
}
async function faultOne(c: Ctx, pass: PendingPassRecord, at: string) {
  const exp = (why: string) => expireOf(c, pass, at, why);
  const sb = c.clr ? scopeBusy(pass, c.boot, c.pr) : null;
  if (sb) return sb;
  if (c.clr && !(c.s && sameNs(pass))) return clearForeign(c, pass);
  if (!c.s)
    return `retained pass belongs to another host or platform (record: ${at}; ${clearHint(c.row, false, c.pr)})`;
  if (process.platform === "win32") return exp(W);
  if (process.platform === "linux" && !sameNs(pass)) return exp(NS);
  const scan = await pp.pendingTasks({
    ...pass,
    pgid: pass.pgid,
    start: pass.start,
  });
  return scanFault(c, pass, scan, exp);
}

export function pendingPassMeta(r: LockRow, dir?: string) {
  const p = resolvePasses(r, fbOf(r, dir));
  if (typeof p === "string") return { reason: BAD_PASS, active: false };
  const active = p.length > 0 && p.every((x) => x.active);
  return { reason: p[0]?.reason ?? null, active };
}
export async function observedPendingPassClear(r: LockRow | null, dir: string) {
  const m = r ? pendingPassMeta(r, dir) : null;
  if (!r || !m?.reason) return true;
  return m.active && (await pendingPassFault(r, null, dir)) === null;
}
