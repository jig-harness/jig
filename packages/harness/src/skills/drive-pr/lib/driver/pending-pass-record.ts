import { procFile } from "./pass-ancestry.ts";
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

type Ctx = { row: LockRow; up: number; s: boolean; log: boolean; dir: string };
const noted = new Set<string>();
const fbOf = (r: LockRow, d?: string) =>
  d ? fallbackPendingPass({ stateDir: d, nonce: r.token }) : null;
const placeOf = (r: LockRow, f: boolean, d = "") =>
  f ? fallbackPath(d, r.token) : `${r.name}${d && ` in ${dbPathFor(d)}`}`;

export function readablePassOf(
  r: LockRow,
  fb: Fb = null,
): PendingPassRecord | null {
  const db = pendingPassOf(r);
  const okDb = db && db !== "unreadable" ? db : null;
  const okFb = fb && fb !== "unreadable" ? fb : null;
  if (
    okDb &&
    okFb &&
    okDb.token === okFb.token &&
    okDb.seq !== undefined &&
    okFb.seq !== undefined &&
    okDb.seq > okFb.seq
  )
    return okDb;
  return okFb ?? okDb;
}

function passClues(p?: PendingPassRecord | null): string {
  if (!p) return "";
  const bits: string[] = [];
  if (p.ownedCgroup?.path) bits.push(`scope ${p.ownedCgroup.path}`);
  if (p.pgid !== undefined) bits.push(`pgid ${p.pgid}`);
  if (p.namespace) bits.push(p.namespace);
  return bits.length ? ` (${bits.join(", ")})` : "";
}

export function manualVerifyAction(
  r: LockRow,
  sameHost: boolean,
  dir = "",
  pass?: PendingPassRecord | null,
  fbAt = "",
  unreadableRec = false,
): string {
  const host = r.host || (sameHost ? "this host" : "another host");
  const rowAt = `${r.name}${dir ? ` in ${dbPathFor(dir)}` : ""}`;
  const fb = fbAt || (dir ? fallbackPath(dir, r.token) : "");
  const removeWhat = fbAt
    ? `remove ${fbAt} (and lock row ${rowAt} if it is also dead or unreadable)`
    : `remove lock row ${rowAt}${fb ? ` (and ${fb} if present)` : ""}`;
  const note = unreadableRec
    ? " (an unreadable record may hide a newer running pass even if another record looks older)"
    : "";
  const check = `Check ${host} — including any container, session, or processes under another user (such as root) — for driver pid ${r.pid} or any pass agent or helper${passClues(pass)}${note}`;
  const act = sameHost
    ? `If work still runs, wait for it or stop it there; only after confirming the driver and every pass process have ended, ${removeWhat} and re-arm, or restart the host`
    : `If it still runs or is suspended, wait for it or stop it on ${host}; only after confirming the driver and every pass process have ended (or ${host} or its container is off), ${removeWhat} and re-arm`;
  return `${check}. ${act}`;
}

export function manualCheckHint(
  r: LockRow,
  sameHost: boolean,
  dir = "",
  pass?: PendingPassRecord | null,
  fbAt = "",
  unreadableRec = false,
): string {
  const host = r.host || (sameHost ? "this host" : "another host");
  const diag = r.detail ? parseDiagText(r.detail) : null;
  const since = diag?.started ?? r.acquired_at;
  const where = diag?.worktree ? ` in ${diag.worktree}` : "";
  const log = diag?.log ? `, log ${diag.log}` : "";
  return `pid ${r.pid} on ${host} since ${since}${where}${log}. ${manualVerifyAction(r, sameHost, dir, pass, fbAt, unreadableRec)}`;
}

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
  const [lim, u, b] = [p.limitSec ?? 5400, p.uptimeSec, lockIdentity().bootId];
  if (u !== undefined && !(b && c.row.boot_id === b) && c.up < u) return null;
  if (lim === 0)
    return `${why} (record: ${at}; pass deadline disabled; ${manualCheckHint(c.row, true, c.dir, p)})`;
  const [win, now] = [lim + 600, tm.currentMs()];
  const ms = tm.parseMs(c.row.renewed_at) || tm.parseMs(c.row.acquired_at);
  const el = Number.isFinite(ms) ? Math.max(0, (now - ms) / 1000) : 0;
  const rem = u !== undefined ? Math.min(win, u + win - c.up) : win - el;
  if (rem > 0) {
    const clearsAt = tm.isoFromMs(now + Math.ceil(rem) * 1000);
    return `${why} (record: ${at}; clears automatically at ${clearsAt} if you wait — automatic expiry does not stop a live pass in another namespace; ${manualCheckHint(c.row, true, c.dir, p)})`;
  }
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
  dir = "",
  fb: Fb = null,
) =>
  `${BAD_PASS} in ${at0} (${manualCheckHint(row, s, dir, readablePassOf(row, fb), all === "fb" ? at0 : "", true)})`;
export const sameNs = (p: PendingPassRecord) =>
  process.platform !== "linux" ||
  (p.namespace !== undefined && p.namespace === linuxPidNamespace());
export async function pendingPassFault(
  row: LockRow,
  fb: Fb = null,
  dir?: string,
  opt?: number | boolean,
): Promise<string | null> {
  const rfb = fb ?? fbOf(row, dir);
  const all = resolvePasses(row, rfb);
  if (Array.isArray(all) && !all.length) return null;
  const { host, host_id: hostId, platform } = row;
  const s = samePidNamespace({ host, hostId, platform });
  const { bootId } = lockIdentity();
  if (s && (await hostRebooted(row, bootId))) return null;
  const at0 = placeOf(row, all === "fb", dir);
  if (typeof all === "string") return badPass(all, at0, row, s, dir, rfb);
  const up = typeof opt === "number" ? opt : bootUptime();
  const c: Ctx = { row, up, s, log: opt === true, dir: dir ?? "" };
  for (const x of all) {
    const f = await faultOne(c, x, placeOf(row, x === rfb, dir));
    if (f !== null) return f;
  }
  return null;
}
async function faultOne(c: Ctx, pass: PendingPassRecord, at: string) {
  const exp = (why: string) => expireOf(c, pass, at, why);
  if (!c.s)
    return `retained pass belongs to another host or platform (record: ${at}; ${manualCheckHint(c.row, false, c.dir, pass)})`;
  if (process.platform === "win32") return exp(W);
  if (!sameNs(pass)) return exp(NS);
  const scan = await pp.pendingTasks({
    ...pass,
    pgid: pass.pgid,
    start: pass.start,
  });
  if ("unknown" in scan)
    return scan.uninspectable
      ? exp(scan.unknown)
      : `${scan.unknown} — inspect those processes (including any container, session, or other user) and wait for them to exit or stop them before re-arming; do not remove the lock while they run`;
  if (!scan.tasks.length) return null;
  const ts = pp.describeTasks(scan.tasks).map((l) => l.trim());
  return `the old pass still has processes: ${ts.join("; ")}. Wait for them to exit or stop them, then re-arm`;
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
