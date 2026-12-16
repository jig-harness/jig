/**
 * Cross-process slot coordination for `jig worker`:
 * - Tracks live worker slots via liveness-backed lease files under
 *   `<stateDir>/leases/<lease-id>.json`, protected by `file-lock.ts` and
 *   validated with `liveness.ts` (`isAliveSync`) so crashed workers never leak
 *   slots while foreign or unverifiable leases stay counted (fail closed).
 * - Reads active dispatcher launches from `state.sqlite` in read-only mode
 *   (`readOnlyStateDb`) so `jig worker` coordinates against live `jig dispatch`
 *   launches without ever creating or migrating `state.sqlite`.
 */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { accountOf } from "../dispatch/lib/account-of.ts";
import { holdingRecords, sharesSlot } from "../dispatch/lib/accounts.ts";
import { type ReadRecord, readLaunches } from "../dispatch/lib/launches.ts";
import type { MachineAccount } from "../dispatch/lib/machine-config.ts";
import { readOnlyStateDb } from "../dispatch/lib/state.ts";
import { stateRoot as dispatchStateRoot } from "../dispatch/receipts.ts";
import { isMapping } from "../shared/config-layers.ts";
import { errnoCode, swallow } from "../shared/errors.ts";
import { tryFileLockSync } from "../shared/file-lock.ts";
import {
  type HostIdentity,
  isAliveSync,
  lockIdentity,
  type ProcessIdentity,
  thisHost,
} from "../shared/liveness.ts";
import { settleOpenReservation } from "../shared/outbound/provider-budget.ts";
import { currentIso, currentMs } from "../shared/time.ts";
import { workerStateRoot } from "./types.ts";

const LEASE_LOCK_NAME = "worker-leases";
const LOCK_WAIT_MS = 3_000;

export interface WorkerLeaseRecord {
  version: 1;
  id: string;
  run_id: string;
  brief_id: string;
  role: string;
  account: string;
  acquired_at: string;
  holder: ProcessIdentity;
}

export interface LeaseHandle {
  readonly record: WorkerLeaseRecord;
  readonly path: string;
  release(): void;
}

export interface ActiveLeaseSnapshot {
  readonly total: number;
  readonly byAccount: Map<string, number>;
  readonly byRole: Map<string, number>;
  readonly activeRunIds: Set<string>;
  readonly unreadable?: string;
}

export interface DispatchSlotSnapshot {
  readonly heldByAccount: Map<string, number>;
  readonly unrecordedWallAccounts: Set<string>;
  readonly unreadable: boolean;
  readonly unreadableReason?: string;
}

export type AcquireLeaseResult =
  | { ok: true; lease: LeaseHandle }
  | { ok: false; kind: "capacity" | "unreadable"; reason: string };

export function leasesDir(stateDir = workerStateRoot()): string {
  return join(stateDir, "leases");
}

const LEASE_STRING_FIELDS = [
  "id",
  "run_id",
  "brief_id",
  "role",
  "account",
  "acquired_at",
] as const;

export function isProcessIdentity(value: unknown): value is ProcessIdentity {
  if (!isMapping(value)) return false;
  return (
    typeof value.hostId === "string" &&
    typeof value.host === "string" &&
    typeof value.bootId === "string" &&
    typeof value.pid === "number" &&
    Number.isInteger(value.pid) &&
    value.pid > 0 &&
    typeof value.start === "string"
  );
}

function parseLease(raw: string): WorkerLeaseRecord | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isMapping(parsed) || parsed.version !== 1) return null;
    if (
      !LEASE_STRING_FIELDS.every((field) => typeof parsed[field] === "string")
    )
      return null;
    if (!isProcessIdentity(parsed.holder)) return null;
    return parsed as unknown as WorkerLeaseRecord;
  } catch (error) {
    swallow(error, "a worker lease file did not parse as JSON");
    return null;
  }
}

type LockOutcome<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Run `fn` while holding the worker leases directory lock. */
function withLeasesLock<T>(
  stateDir: string,
  fn: (dir: string) => T,
): LockOutcome<T> {
  const dir = leasesDir(stateDir);
  let root: string;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    root = realpathSync(dir);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    swallow(error, "the worker leases directory could not be prepared");
    return {
      ok: false,
      reason: `worker leases directory could not be prepared: ${msg}`,
    };
  }
  const key = join(root, "slots");
  const deadline = performance.now() + LOCK_WAIT_MS;
  do {
    const locked = tryFileLockSync(key, () => fn(dir), {
      root,
      name: LEASE_LOCK_NAME,
    });
    if (locked !== null) return { ok: true, value: locked.value };
    Bun.sleepSync(15);
  } while (performance.now() < deadline);
  const reason = `timed out after ${LOCK_WAIT_MS}ms waiting for worker leases lock`;
  swallow(new Error(reason), reason);
  return { ok: false, reason };
}

function removeStaleFile(file: string, label: string): void {
  try {
    rmSync(file, { force: true });
  } catch (error) {
    swallow(error, label);
  }
}

type LeaseInspection =
  | { kind: "active"; lease: WorkerLeaseRecord }
  | { kind: "empty" }
  | { kind: "unreadable"; reason: string };

function writeLeaseAtomically(path: string, content: string): void {
  const staging = `${path}.${process.pid}.tmp`;
  writeFileSync(staging, content, { flag: "wx", mode: 0o600 });
  renameSync(staging, path);
}

function reapDeadLeaseFile(
  file: string,
  lease: WorkerLeaseRecord,
): LeaseInspection {
  let settled = false;
  try {
    settled = settleOpenReservation(
      `worker:${lease.run_id}:${lease.brief_id}`,
      currentMs(),
    );
  } catch (error) {
    swallow(error, "abandoned worker spend reservation could not settle");
  }
  if (!settled) {
    return {
      kind: "unreadable",
      reason: `abandoned spend reservation for dead worker lease ${lease.id} could not be settled`,
    };
  }
  removeStaleFile(file, "a stale worker lease could not be reaped");
  return { kind: "empty" };
}

function inspectLeaseFile(
  file: string,
  here: HostIdentity,
  reapStale: boolean,
): LeaseInspection {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return { kind: "empty" };
    const msg = error instanceof Error ? error.message : String(error);
    swallow(error, `worker lease file ${file} could not be read`);
    return {
      kind: "unreadable",
      reason: `worker lease file could not be read: ${msg}`,
    };
  }
  const lease = parseLease(raw);
  if (lease === null) {
    const reason = `worker lease file ${file} is malformed or has an unsupported version`;
    swallow(new Error(reason), reason);
    return { kind: "unreadable", reason };
  }
  const verdict = isAliveSync(lease.holder, here);
  if (verdict.ok && verdict.value.state === "dead") {
    return reapStale ? reapDeadLeaseFile(file, lease) : { kind: "empty" };
  }
  return { kind: "active", lease };
}

function emptyLeaseSnapshot(unreadable?: string): ActiveLeaseSnapshot {
  return {
    total: 0,
    byAccount: new Map(),
    byRole: new Map(),
    activeRunIds: new Set(),
    ...(unreadable === undefined ? {} : { unreadable }),
  };
}

/**
 * Inspect active worker leases under `dir`. Leases whose holder identity is
 * provably dead (`isAliveSync` -> `ok({ state: "dead" })`) are reaped when
 * `reapStale` is true. Foreign, unverifiable, or unreadable leases fail closed.
 */
function scanLeasesUnlocked(
  dir: string,
  reapStale: boolean,
): ActiveLeaseSnapshot {
  const byAccount = new Map<string, number>();
  const byRole = new Map<string, number>();
  const activeRunIds = new Set<string>();
  let total = 0;
  const here = thisHost();
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if (errnoCode(error) === "ENOENT")
      return { total, byAccount, byRole, activeRunIds };
    const msg = error instanceof Error ? error.message : String(error);
    swallow(error, "the worker leases directory could not be read");
    return emptyLeaseSnapshot(
      `worker leases directory could not be read: ${msg}`,
    );
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const inspected = inspectLeaseFile(join(dir, name), here, reapStale);
    if (inspected.kind === "unreadable")
      return emptyLeaseSnapshot(inspected.reason);
    if (inspected.kind === "empty") continue;
    const { lease } = inspected;
    total++;
    byAccount.set(lease.account, (byAccount.get(lease.account) ?? 0) + 1);
    byRole.set(lease.role, (byRole.get(lease.role) ?? 0) + 1);
    activeRunIds.add(lease.run_id);
  }
  return { total, byAccount, byRole, activeRunIds };
}

/** Read currently active worker leases (and reap provably dead ones when `reapStale`). */
export function readActiveLeases(
  stateDir = workerStateRoot(),
  reapStale = true,
): ActiveLeaseSnapshot {
  const dir = leasesDir(stateDir);
  if (!reapStale) return scanLeasesUnlocked(dir, false);
  const locked = withLeasesLock(stateDir, (lockedDir) =>
    scanLeasesUnlocked(lockedDir, true),
  );
  return locked.ok ? locked.value : emptyLeaseSnapshot(locked.reason);
}

function readEndedUnrecordedWallIds(
  db: Database,
  ids: readonly string[],
): { ids: Set<string>; unreadable?: string } {
  const found = new Set<string>();
  const batches = Math.ceil(ids.length / 500);
  for (const chunk of Array.from({ length: batches }, (_, batch) =>
    ids.slice(batch * 500, (batch + 1) * 500),
  )) {
    const rows = db
      .query(
        `SELECT id, exit FROM launches WHERE exit IS NOT NULL AND id IN (${chunk.map(() => "?").join(",")})`,
      )
      .all(...chunk) as Array<{ id: string; exit: string | null }>;
    for (const row of rows) {
      if (typeof row.exit !== "string") continue;
      try {
        const parsed: unknown = JSON.parse(row.exit);
        if (!isMapping(parsed))
          return {
            ids: found,
            unreadable: `dispatcher launch ${row.id} has malformed exit JSON`,
          };
        if (parsed.wallUnrecorded === true) found.add(row.id);
      } catch (error) {
        swallow(error, `dispatcher launch ${row.id} exit JSON did not parse`);
        return {
          ids: found,
          unreadable: `dispatcher launch ${row.id} exit JSON did not parse`,
        };
      }
    }
  }
  return { ids: found };
}

function tallyDispatchRecords(
  accounts: MachineAccount[],
  records: readonly ReadRecord[],
  endedUnrecordedIds: ReadonlySet<string>,
): Pick<DispatchSlotSnapshot, "heldByAccount" | "unrecordedWallAccounts"> {
  const heldByAccount = new Map<string, number>();
  const unrecordedWallAccounts = new Set<string>();
  const holding = holdingRecords(records);
  for (const record of holding.values()) {
    if (sharesSlot(accounts, holding, record)) continue;
    const name = accountOf(accounts, record);
    if (name !== null)
      heldByAccount.set(name, (heldByAccount.get(name) ?? 0) + 1);
  }
  for (const r of records) {
    const endedUnrecorded = endedUnrecordedIds.has(r.record.id);
    const unknownUnrecorded =
      r.state.kind === "unknown" && r.state.wallUnrecorded === true;
    if (!endedUnrecorded && !unknownUnrecorded) continue;
    const name = accountOf(accounts, r.record);
    if (name !== null) unrecordedWallAccounts.add(name);
  }
  return { heldByAccount, unrecordedWallAccounts };
}

/**
 * Read active dispatcher launches from `state.sqlite` in read-only mode
 * (never creating or migrating `state.sqlite`). Fails closed on unreadable
 * database state or unreadable launch rows.
 */
export async function readDispatchSlots(
  accounts: MachineAccount[],
  dispatchRoot = dispatchStateRoot(),
): Promise<DispatchSlotSnapshot> {
  const empty = {
    heldByAccount: new Map<string, number>(),
    unrecordedWallAccounts: new Set<string>(),
  };
  const opened = readOnlyStateDb(dispatchRoot);
  if (!opened.ok) {
    swallow(
      opened.failure.cause ?? new Error(opened.failure.reason),
      opened.failure.reason,
    );
    return {
      ...empty,
      unreadable: true,
      unreadableReason: opened.failure.reason,
    };
  }
  if (opened.value === null) return { ...empty, unreadable: false };
  const handle = opened.value;
  try {
    const read = await readLaunches(dispatchRoot, thisHost(), handle.db);
    if (read.unreadable.length > 0) {
      const reason = `dispatcher state.sqlite has ${read.unreadable.length} unreadable launch record(s): ${read.unreadable[0] ?? ""}`;
      swallow(new Error(reason), reason);
      return { ...empty, unreadable: true, unreadableReason: reason };
    }
    const endedUnrecorded = readEndedUnrecordedWallIds(
      handle.db,
      read.records.map((r) => r.record.id),
    );
    if (endedUnrecorded.unreadable !== undefined)
      return {
        ...empty,
        unreadable: true,
        unreadableReason: endedUnrecorded.unreadable,
      };
    return {
      ...tallyDispatchRecords(accounts, read.records, endedUnrecorded.ids),
      unreadable: false,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    swallow(error, "dispatcher launches could not be read for worker slots");
    return {
      ...empty,
      unreadable: true,
      unreadableReason: `dispatcher launches could not be read: ${msg}`,
    };
  } finally {
    handle.db.close();
  }
}

export interface AcquireLeaseInput {
  stateDir?: string;
  runId: string;
  briefId: string;
  role: string;
  candidates: readonly MachineAccount[];
  hostMaxConcurrency: number;
  roleMaxConcurrency: number;
  dispatchHeldByAccount: ReadonlyMap<string, number>;
}

/**
 * Atomically claim one worker slot lease on the first candidate account with
 * available capacity under `workers.max_concurrency`, role `max_concurrency`,
 * and `account.max_per_account`. Fails closed on lock timeout or unreadable leases.
 */
export function tryAcquireLease(input: AcquireLeaseInput): AcquireLeaseResult {
  const stateDir = input.stateDir ?? workerStateRoot();
  const locked = withLeasesLock<AcquireLeaseResult>(stateDir, (dir) => {
    const active = scanLeasesUnlocked(dir, true);
    if (active.unreadable !== undefined) {
      return { ok: false, kind: "unreadable", reason: active.unreadable };
    }
    if (active.total >= input.hostMaxConcurrency) {
      return {
        ok: false,
        kind: "capacity",
        reason: `workers.max_concurrency (${input.hostMaxConcurrency}) reached`,
      };
    }
    if ((active.byRole.get(input.role) ?? 0) >= input.roleMaxConcurrency) {
      return {
        ok: false,
        kind: "capacity",
        reason: `role '${input.role}' max_concurrency (${input.roleMaxConcurrency}) reached`,
      };
    }
    const chosen = input.candidates.find((account) => {
      const dispatchHeld = input.dispatchHeldByAccount.get(account.name) ?? 0;
      const workerHeld = active.byAccount.get(account.name) ?? 0;
      return dispatchHeld + workerHeld < account.maxPerAccount;
    });
    if (chosen === undefined) {
      return {
        ok: false,
        kind: "capacity",
        reason: `capacity exhausted for role '${input.role}' before spawn`,
      };
    }
    const id = `${input.runId}-${input.briefId}-${randomUUID().slice(0, 8)}`;
    const record: WorkerLeaseRecord = {
      version: 1,
      id,
      run_id: input.runId,
      brief_id: input.briefId,
      role: input.role,
      account: chosen.name,
      acquired_at: currentIso(),
      holder: lockIdentity(process.pid),
    };
    const path = join(dir, `${id}.json`);
    writeLeaseAtomically(path, `${JSON.stringify(record)}\n`);
    let released = false;
    return {
      ok: true,
      lease: {
        record,
        path,
        release() {
          if (released) return;
          released = true;
          removeStaleFile(path, "a worker slot lease could not be removed");
        },
      },
    };
  });
  return locked.ok
    ? locked.value
    : { ok: false, kind: "unreadable", reason: locked.reason };
}
