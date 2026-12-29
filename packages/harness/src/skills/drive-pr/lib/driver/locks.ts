/** Acquire and release generation-addressed driver locks without removing a successor's. */
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  isAliveSync,
  ownIdentity,
} from "../../../../../../../plugin/shared/liveness.ts";
import { fail } from "../../../../../../../plugin/shared/drive/cli.ts";
import {
  type ClaimDiag,
  parseDiagText,
  recordedHolderLive,
  samePidNamespace,
} from "../claim.ts";
import { formatAccountIdentity } from "../identity.ts";
import { dbPathFor, driveDb } from "../state/db.ts";
import * as lk from "../state/lock.ts";
type Row = lk.LockRow;
const { renewLockRow } = lk;
import * as ppr from "./pending-pass-record.ts";

// ── Single-instance locking ─────────────────────────────────────────────────

/**
 * ONE driver per shared resource, and a drive has TWO of them, so there are
 * two locks (each keying is correct against the other's hazard):
 *
 *   - the WORKTREE. Two drivers in one worktree edit, commit and push the
 *     same working tree, whether or not they target the same PR, so this
 *     lock is keyed by worktree and carries the PR only as diagnostics.
 *   - the PR. Two drivers in different worktrees never cross-ship edits, but
 *     they race pushes to one head branch and share the clone-wide durable
 *     state, so this lock is keyed by PR.
 *
 * Acquired in that fixed order, always, so two drivers contending for both
 * can never deadlock against each other.
 *
 * A lock is a row of the drive database's `locks` table (`state/lock.ts`):
 * the holder's process identity, the token of this acquisition, the
 * diagnostics (`ClaimDiag`) and the heartbeat. Staleness is keyed to the
 * holder's LIVENESS (`claim.ts`'s `claimLive`) rather than to a fixed age: a
 * lock whose holder is judged dead is stale however young. A live pid whose
 * recorded start time still matches is the holder itself and is honoured
 * however old its heartbeat. Any other live pid is honoured only while the
 * heartbeat is renewed, because a pid alone cannot tell the driver from a
 * stranger the OS handed its number to.
 * Every later write and removal addresses this acquisition's token, so a
 * driver whose lock was recovered by another can neither renew nor release
 * its successor's.
 */
export interface DriveLock {
  /** A recovery label binds a temporary holder to the acquisition it reconciles. */
  label?: string;
  /** The clone's state directory, beside the database the lock lives in. */
  stateDir: string;
  /** The lock's name: `pr-drive-<PR>` or `pr-drive-worktree-<key>`. */
  name: string;
  /** What it protects, for the refusal message. */
  what: string;
  /**
   * Written into the lock's diagnostics at take time: what an exit-11
   * refusal and the `drives.ts` listing can show about THIS driver.
   * Liveness ignores it; guarded ledger recovery also matches its acquisition.
   */
  diag?: ClaimDiag;
  /** This process's acquisition token, set when it is taken. */
  nonce?: string;
}

/** The name of a PR's driver lock. */
export function prLockName(pr: string): string {
  return `pr-drive-${pr}`;
}

/** A lock as a person reads it: its name and the database it is in. */
export function lockLabel(lock: { stateDir: string; name: string }): string {
  return `${lock.name} in ${dbPathFor(lock.stateDir)}`;
}

/** Who holds a driver lock, as one row says. */
export interface Claim {
  name: string;
  nonce: string;
  pid: number;
  host: string;
  hostId: string;
  bootId: string;
  start: string;
  platform: string;
  diag: ClaimDiag | null;
  /** When the holder last renewed its heartbeat. */
  renewedAt: string;
  pendingPassReason: string | null;
  pendingPassActive?: boolean;
}

/** The claim a lock row records. */
function claimOf(row: lk.LockRow, dir?: string): Claim {
  const pm = ppr.pendingPassMeta(row, dir);
  return {
    name: row.name,
    nonce: row.token,
    pid: row.pid,
    host: row.host,
    hostId: row.host_id,
    bootId: row.boot_id,
    start: row.start,
    platform: row.platform,
    diag: row.detail === null ? null : parseDiagText(row.detail),
    renewedAt: row.renewed_at,
    pendingPassReason: pm.reason,
    pendingPassActive: pm.active,
  };
}

/** The holder of driver lock `name`, or `null` when nobody holds it. */
export function inspectLock(stateDir: string, name: string): Claim | null {
  const row = lk.readLockRow(driveDb(stateDir), name);
  return row === null ? null : claimOf(row, stateDir);
}

/**
 * Is the holder alive? `claim.ts`'s rule, shared with the operator listing
 * so `drives.ts` can never call a lock live that recovery would take, or
 * the reverse: a holder judged dead by its recorded identity is gone; a
 * live pid counts while its heartbeat is inside the window, and past it only
 * when the process at the pid is confirmed to be the recorded holder.
 */
export function claimAlive(claim: Claim): boolean {
  return recordedHolderLive(claim);
}

/**
 * Is the holder's process confirmed gone: on this host and pid namespace, and
 * judged dead by its recorded identity (its pid answers no signal, or now
 * belongs to a process with another start time or boot)? Stricter than a
 * lock that merely reads stale: a live pid whose heartbeat aged out is not
 * gone, and a holder this host cannot judge is never confirmed gone.
 */
export function holderGone(claim: Claim): boolean {
  if (!samePidNamespace(claim)) return false;
  const verdict = isAliveSync({
    hostId: claim.hostId,
    host: claim.host,
    bootId: claim.bootId,
    pid: claim.pid,
    start: claim.start,
  });
  return verdict.ok && verdict.value.state === "dead";
}

/** The claim of the live driver holding lock `name`, else `null`. */
export function liveHolder(stateDir: string, name: string): Claim | null {
  const claim = inspectLock(stateDir, name);
  return claim !== null && claimAlive(claim) ? claim : null;
}

/** Take the lock over `seen` (or a free slot); whether this process now holds it. */
function takeLock(lock: DriveLock, seen: lk.LockRow | null): boolean {
  const nonce = randomBytes(12).toString("hex");
  let taken: boolean;
  try {
    taken = lk.takeLockRow(driveDb(lock.stateDir), lock.name, seen, {
      token: nonce,
      label: lock.label ?? "drive.ts",
      // With its creation time on Windows too, which tells this driver from a
      // later process at its pid once the heartbeat has aged out.
      holder: ownIdentity(),
      detail: lock.diag === undefined ? null : JSON.stringify(lock.diag),
    });
  } catch (error) {
    console.error(
      `drive.ts: could not publish lock ${lockLabel(lock)} (${error instanceof Error ? error.message : String(error)}).`,
    );
    return false;
  }
  if (taken) lock.nonce = nonce;
  return taken;
}

function refuseHeld(l: DriveLock, h: Claim, r: Row): never {
  const f = !samePidNamespace(h);
  const host = h.host || (f ? "another host" : "this host");
  const about = h.diag
    ? [
        `That driver is working PR #${h.diag.pr} from ${h.diag.worktree}`,
        `(started ${h.diag.started}). Its log: ${h.diag.log}`,
        `Account: ${formatAccountIdentity(h.diag.account)}`,
      ]
    : [];
  const fb = ppr.fallbackPendingPass({ stateDir: l.stateDir, nonce: r.token });
  const pass = ppr.readablePassOf(r, fb);
  const bad = ppr.pendingPassOf(r) === "unreadable" || fb === "unreadable";
  const otherNs =
    !f && pass !== null && pass.namespace !== undefined && !ppr.sameNs(pass);
  const extra = f
    ? [
        `Lock: ${lockLabel(l)}. Last heartbeat ${h.renewedAt}. A foreign host's lock is never taken over by itself.`,
        ppr.manualVerifyAction(r, false, l.stateDir, pass, "", bad),
      ]
    : otherNs
      ? [
          `Lock: ${lockLabel(l)}. Last heartbeat ${h.renewedAt}. Recorded pass ran in Linux PID namespace ${pass.namespace}; if it is in another container or namespace, local drives.ts --stop cannot reach it.`,
          ppr.manualVerifyAction(r, true, l.stateDir, pass, "", bad),
        ]
      : [
          `Lock: ${lockLabel(l)}. List live drives: drives.ts (same directory); stop one: drives.ts --stop <PR>.`,
          "If that loop hangs or is gone, run drives.ts --stop <PR>. An aged heartbeat frees the lock only when its holder cannot be confirmed running.",
        ];
  fail(
    11,
    `drive.ts: another driver already holds the ${l.what} lock (pid ${h.pid} on ${host}, since ${h.diag?.started ?? r.acquired_at}) — refusing to start a second loop.`,
    ...about,
    ...extra,
  );
}

/**
 * Acquire, recovering a lock whose holder is gone by replacing the row that
 * was observed: of two contenders that observed the same stale holder, one
 * replaces it and the other's replace finds a token it did not see, and
 * refuses rather than drives.
 */
export function acquire(lock: DriveLock, pr: string, checked?: Row): void {
  if (takeLock(lock, null)) return;
  const row = lk.readLockRow(driveDb(lock.stateDir), lock.name);
  const held = row === null ? null : claimOf(row);
  if (row && held && claimAlive(held)) refuseHeld(lock, held, row);
  if (
    row !== null &&
    ppr.pendingPassMeta(row, lock.stateDir).reason !== null &&
    rowKey(checked) !== rowKey(row)
  ) {
    fail(
      11,
      `drive.ts: ${lock.what} lock retains an unwitnessed pass. Check it on its original host and re-arm once the scan is clear.`,
    );
  }
  if (held !== null) {
    console.error(
      `drive.ts: recovered a stale ${lock.what} lock (owner pid ${held.pid} is gone)`,
    );
  }
  if (!takeLock(lock, row)) {
    fail(
      11,
      `drive.ts: lost the ${lock.what} lock race for PR #${pr} — another driver recovered the same stale lock first.`,
    );
  }
}

/** Normal drive admission also witnesses the pass protected by a retained lock. */
const rk = (stateDir: string, nonce: string) => ({ stateDir, nonce });
const rowKey = (r?: Row | null) =>
  r && `${r.token}\0${r.renewed_at}\0${r.detail}`;
export async function acquireAfterPendingPass(
  lock: DriveLock,
  pr: string,
): Promise<void> {
  const row = lk.readLockRow(driveDb(lock.stateDir), lock.name);
  const fallback =
    row === null
      ? null
      : ppr.fallbackPendingPass({ stateDir: lock.stateDir, nonce: row.token });
  if (row === null || (ppr.pendingPassOf(row) === null && fallback === null))
    return acquire(lock, pr);
  const claim = claimOf(row, lock.stateDir);
  if (claimAlive(claim)) return acquire(lock, pr);
  if (samePidNamespace(claim) && !holderGone(claim))
    fail(
      11,
      `drive.ts: ${lock.what} lock retains an unwitnessed pass (${ppr.manualCheckHint(row, true, lock.stateDir, ppr.readablePassOf(row, fallback), "", ppr.pendingPassOf(row) === "unreadable" || fallback === "unreadable")}).`,
    );
  const fault = await ppr.pendingPassFault(row, fallback, lock.stateDir, true);
  if (fault !== null)
    fail(
      11,
      `drive.ts: ${lock.what} lock retains an unwitnessed pass: ${fault}.`,
    );
  acquire(lock, pr, row);
  if (fallback) ppr.removeFallbackPendingPass(rk(lock.stateDir, row.token));
}

/** Reserve exactly the acquisition whose complete termination a recovery witnessed. */
export function acquireObservedLock(
  lock: DriveLock,
  expectedNonce: string | null,
  checked?: lk.LockRow,
): boolean {
  const row = lk.readLockRow(driveDb(lock.stateDir), lock.name);
  if ((row?.token ?? null) !== expectedNonce) return false;
  const pm = row ? ppr.pendingPassMeta(row, lock.stateDir) : null;
  const ok = !pm?.reason || (pm.active && rowKey(checked) === rowKey(row));
  if (!ok || !takeLock(lock, row)) return false;
  if (row) ppr.removeFallbackPendingPass(rk(lock.stateDir, row.token));
  return true;
}

/** Renew this acquisition's heartbeat; `false` when the lock is no longer this acquisition's. */
export function renewLock(lock: DriveLock, diag?: ClaimDiag): boolean {
  if (lock.nonce === undefined) return true;
  return renewLockRow(
    driveDb(lock.stateDir),
    lock.name,
    lock.nonce,
    diag === undefined ? undefined : JSON.stringify(diag),
  );
}

/** Where a driver keeps its process registry on Windows, while it holds `lock`. */
export function processRegistryDir(lock: DriveLock): string | null {
  return lock.nonce === undefined
    ? null
    : join(lock.stateDir, `${lock.name}.processes.${lock.nonce}`);
}

/**
 * Release ONLY the acquisition this process took, and leave the slot free:
 * the row goes only while it still carries this acquisition's token, so a
 * successor's lock is never removed. Its process registry goes with it.
 */
export function release(lock: DriveLock): void {
  if (lock.nonce === undefined) return;
  const registry = processRegistryDir(lock);
  if (registry !== null) rmSync(registry, { recursive: true, force: true });
  ppr.removeFallbackPendingPass(lock);
  lk.releaseLockRow(driveDb(lock.stateDir), lock.name, lock.nonce);
}
