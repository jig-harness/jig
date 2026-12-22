/** Hourly outbound call totals in the existing budget database; recording never stops a call. */
import type { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { launchOf } from "../launched-session.ts";
import { errnoCode, swallow } from "../errors.ts";
import { inTransaction, openDatabase, openReadOnly } from "../records/db.ts";
import { currentMs } from "../time.ts";
import {
  budgetPath,
  credentialKey,
  parseRecord,
  type BudgetRecord,
} from "./budget.ts";
import type { FailureClass } from "./failure.ts";
import { queryOperation } from "./operations.ts";
import { BUDGET_MIGRATIONS } from "./schema.ts";

const LEDGER_RETENTION_MS = 7 * 24 * 3_600_000;
/**
 * The operation and caller of the row that holds spending no counted call
 * explains: what a balance the system reported shows was spent beyond what
 * the record had counted. No operation or caller name takes this form.
 */
export const UNATTRIBUTED = "(unattributed)";
const HOUR = 3_600_000;
const CONTENTION_RECORD_WAIT_MS = 1_000;
const CONTENTION_RECORD_RETRY_MS = 50;
export interface CallRecord {
  system: string;
  credential: string;
  /** The quota owner's record key, where the system keeps one apart from the credential (GitHub). */
  owner?: string | null;
  /** The window of the owner's record spent: `requests`, `complexity`, `search`, `none` or `unknown`. */
  window?: string | null;
  operation: string;
  caller?: string;
  /** The repository the call addressed, `owner/name` lowercased, where the transport knows it; absent or `null` for a call on no known repository. */
  repository?: string | null;
  requests?: number;
  /** Of `requests`, how many a conditional request had answered `304 Not Modified`. */
  notModified?: number;
  cost?: number | null;
  /** The cost is only a known portion of this request; retain it while counting the remainder as unknown. */
  unknownCost?: boolean;
  unit?: string;
  estimated?: boolean;
  durationMs: number;
  failure?: FailureClass | null;
  at?: number;
  path?: string;
  /** An idempotency key: a record whose key the ledger already holds adds nothing. */
  once?: string;
}
/** A correction of an earlier unknown-cost call record, applied idempotently. */
export interface CallReconciliation extends Omit<CallRecord, "once"> {
  /** The idempotency key the initial record claimed (e.g. `pass:<launch>`). */
  initialOnce: string;
  /** The idempotency key this correction claims (e.g. `pass-reconcile:<launch>`). */
  reconcileOnce: string;
  /** Any known portion already added to `cost` by the initial record (default 0). */
  priorCost?: number;
}
export interface LedgerRow {
  hour: number;
  system: string;
  credential: string;
  operation: string;
  caller: string;
  unit: string;
  requests: number;
  /** Of `requests`, how many a conditional request had answered `304 Not Modified`; 0 for a row written without the count. */
  notModified?: number;
  cost: number;
  unknownCost: number;
  estimated: number;
  durationMs: number;
  failures: Partial<Record<FailureClass, number>>;
  /**
   * The quota owner's record the row's calls spent: as recorded, else the
   * owner the machine knows for the credential; `null` when neither names
   * one (the credential's own record).
   */
  owner?: string | null;
  /** The window of that record they spent, as recorded; `null` for a row written without one, whose window a reader infers. */
  window?: string | null;
  /**
   * The parts of the row's spending each known repository took, as
   * recorded; what the row holds beyond them was spent on no known
   * repository. Empty for a row written without one, or read from a
   * database that keeps none.
   */
  repositories?: RepositoryPart[];
}
/** The part of a ledger row's spending one repository took. */
export interface RepositoryPart {
  repository: string;
  requests: number;
  cost: number;
  unknownCost: number;
  notModified: number;
}
export interface LedgerReport {
  rows: LedgerRow[];
  balances: { key: string; system: string; record: BudgetRecord }[];
  unavailable?: boolean;
}
interface Context {
  operation?: string;
  caller?: string;
  path?: string;
  writer?: (record: CallRecord) => void;
}
const context = new AsyncLocalStorage<Context>();
// A harness may provide fixture storage before loading any installed plugin
// copy. The global name makes that dependency common to copies in one realm.
declare global {
  var __jigDefaultLedgerPath: string | undefined;
}
/** Supply default storage without changing the home directory; null restores machine storage. */
export function setDefaultLedgerPath(path: string | null): void {
  globalThis.__jigDefaultLedgerPath = path ?? undefined;
}
/** The budget database this process writes: the machine's, or the storage a harness supplied. */
export function defaultLedgerPath(): string {
  return globalThis.__jigDefaultLedgerPath ?? budgetPath();
}

/** The budget database a write in this context goes to: a test's isolated one (`withLedgerPath`), else `defaultLedgerPath`. */
export function currentLedgerPath(): string {
  return context.getStore()?.path ?? defaultLedgerPath();
}

/** Attribute concurrent calls to one run without changing process-wide state. */
export function withCaller<T>(caller: string, fn: () => T): T {
  return context.run({ ...context.getStore(), caller }, fn);
}
/** Attribute a compound tracker operation while retaining every actual call's cost. */
export function withOperation<T>(operation: string, fn: () => T): T {
  return context.run({ ...context.getStore(), operation }, fn);
}
/** An isolated database for a caller's tests, inherited by asynchronous sends. */
export function withLedgerPath<T>(path: string, fn: () => T): T {
  return context.run({ ...context.getStore(), path }, fn);
}
/** An isolated writer for transport tests; the normal writer remains best effort. */
export function withLedgerWriter<T>(
  writer: (record: CallRecord) => void,
  fn: () => T,
): T {
  return context.run({ ...context.getStore(), writer }, fn);
}
/** The caller inherited by child processes, otherwise the skill command a person ran. */
function currentCaller(): string {
  return (
    context.getStore()?.caller ??
    process.env.JIG_OUTBOUND_CALLER ??
    (launchOf()
      ? `pass:${launchOf()}`
      : `skill:${basename(process.argv[1] ?? "jig")}`)
  );
}
/** The caller to preserve when this process starts an outbound-capable child. */
export function callerForChild(): string {
  return currentCaller();
}
/** Named GraphQL operation, or a stable opaque name for an anonymous document. */
export function operationName(query: string): string {
  return queryOperation(query, (text) =>
    createHash("sha256").update(text).digest("hex").slice(0, 12),
  );
}
function positive(n: number | undefined, fallback = 0): number {
  return n !== undefined && Number.isFinite(n) && n >= 0 ? n : fallback;
}
/** Highest pruned retention cutoff per open Database handle so retention sweeps run once per hour, not per API call. */
const lastPrunedCutoff = new WeakMap<Database, number>();

function pruneLedgerHours(db: Database, cutoff: number): void {
  db.query("DELETE FROM outbound_cost WHERE hour < ?").run(cutoff);
  db.query("DELETE FROM outbound_cost_quota WHERE hour < ?").run(cutoff);
  db.query("DELETE FROM outbound_cost_not_modified WHERE hour < ?").run(cutoff);
  db.query("DELETE FROM outbound_cost_repository WHERE hour < ?").run(cutoff);
}

/**
 * The row's quota owner and window sit beside it, in a table of their own, so
 * a copy that writes the row's columns by position still can.
 */
function writeQuota(
  db: Database,
  keys: (string | number)[],
  input: CallRecord,
): void {
  if (input.owner == null && input.window == null) return;
  db.query(
    "INSERT OR REPLACE INTO outbound_cost_quota VALUES (?,?,?,?,?,?,?,?)",
  ).run(...keys, input.owner ?? null, input.window ?? null);
}
/** Add an attempt's `304 Not Modified` answers to its row's count, kept beside the row like its quota. */
function writeNotModified(
  db: Database,
  keys: (string | number)[],
  input: CallRecord,
): void {
  const count = positive(input.notModified);
  if (count === 0) return;
  db.query(
    "INSERT INTO outbound_cost_not_modified VALUES (?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET not_modified = not_modified + excluded.not_modified",
  ).run(...keys, count);
}
/** Add an attempt to its repository's part of its row, kept beside the row like its quota; an attempt on no known repository adds to none. */
function writeRepository(
  db: Database,
  keys: (string | number)[],
  input: CallRecord,
  part: Omit<RepositoryPart, "repository">,
): void {
  const repository = input.repository?.trim().toLowerCase() ?? "";
  if (repository === "") return;
  db.query(
    "INSERT INTO outbound_cost_repository VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET requests = requests + excluded.requests, cost = cost + excluded.cost, unknown_cost = unknown_cost + excluded.unknown_cost, not_modified = not_modified + excluded.not_modified",
  ).run(
    ...keys,
    repository,
    part.requests,
    part.cost,
    part.unknownCost,
    part.notModified,
  );
}
function hasOnce(db: Database, key: string): boolean {
  return onceAt(db, key) !== null;
}
/** When the record that claimed `key` happened; `null` when none did. */
function onceAt(db: Database, key: string): number | null {
  const row = db
    .query("SELECT at FROM outbound_cost_once WHERE key = ?")
    .get(key) as { at: number } | null;
  return row?.at ?? null;
}
/** The row key tuple matching `outbound_cost`'s primary key order. */
type RowKeyTuple = [number, string, string, string, string, string];
/** The aggregate row and normalized repository an idempotent ledger record counted in. */
interface OnceRow extends RowKeys {
  repository: string;
}
const PASS_ONCE_PREFIX = "pass:";
const PROVIDER_SYSTEM_PREFIX = "model-provider:";
function onceRow(db: Database, key: string): OnceRow | null {
  return db
    .query(
      "SELECT hour, system, credential, operation, caller, unit, repository FROM outbound_cost_once_row WHERE key = ?",
    )
    .get(key) as OnceRow | null;
}
function writeOnceRow(
  db: Database,
  key: string,
  keys: RowKeyTuple,
  repository: string,
): void {
  db.query(
    "INSERT OR REPLACE INTO outbound_cost_once_row VALUES (?,?,?,?,?,?,?,?)",
  ).run(key, ...keys, repository);
}
function matchesOnceRow(
  owner: OnceRow,
  keys: RowKeyTuple,
  repository: string,
): boolean {
  return (
    owner.hour === keys[0] &&
    owner.system === keys[1] &&
    owner.credential === keys[2] &&
    owner.operation === keys[3] &&
    owner.caller === keys[4] &&
    owner.unit === keys[5] &&
    owner.repository === repository
  );
}
/**
 * Ownership inferred for a historical procedure pass whose `outbound_cost_once`
 * key predates `outbound_cost_once_row`. `tools/procedures/spend.ts` always
 * wrote `Procedure` / `procedure` / `micro-dollars` beside its `provider_pass`
 * row, so that row proves the exact ledger target.
 */
function historicalProcedureRow(
  db: Database,
  key: string,
  initialAt: number,
): OnceRow | null {
  if (!key.startsWith(PASS_ONCE_PREFIX)) return null;
  const hasPassTable =
    db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='provider_pass'",
      )
      .get() !== null;
  if (!hasPassTable) return null;
  const launch = key.slice(PASS_ONCE_PREFIX.length);
  const pass = db
    .query(
      "SELECT account, provider, stage, repository FROM provider_pass WHERE launch = ?",
    )
    .get(launch) as {
    account: string;
    provider: string;
    stage: string;
    repository: string | null;
  } | null;
  if (pass === null || pass.stage !== "procedure") return null;
  const system = `${PROVIDER_SYSTEM_PREFIX}${pass.provider}`;
  return {
    hour: Math.floor(initialAt / HOUR) * HOUR,
    system,
    credential: credentialKey(system, pass.account),
    operation: "Procedure",
    caller: "procedure",
    unit: "micro-dollars",
    repository: pass.repository?.trim().toLowerCase() ?? "",
  };
}
/**
 * Claim `key` in the transaction that adds its record, so the two are written
 * together or not at all; `false` when an earlier record claimed it. A key is
 * kept as long as the rows it was added to.
 */
function claimOnce(db: Database, key: string, at: number): boolean {
  const cutoff = at - LEDGER_RETENTION_MS;
  db.query(
    "DELETE FROM outbound_cost_once_row WHERE key IN (SELECT key FROM outbound_cost_once WHERE at < ?)",
  ).run(cutoff);
  db.query("DELETE FROM outbound_cost_once WHERE at < ?").run(cutoff);
  return (
    db
      .query("INSERT OR IGNORE INTO outbound_cost_once VALUES (?,?)")
      .run(key, at).changes > 0
  );
}
/** Record one actual attempt (or a local refusal with zero requests), retaining no payload or secret. Whether it is written now. */
export function recordCall(input: CallRecord): boolean {
  const until =
    input.failure === "local-contention"
      ? performance.now() + CONTENTION_RECORD_WAIT_MS
      : 0;
  return writeCall(input, until);
}

/**
 * Correct an earlier unknown-cost call once its actual cost is known, or write
 * it whole if the initial write never landed within the retention window — or
 * its row has gone. Idempotent per `reconcileOnce`. Whether the ledger now
 * holds the correction: a claimed initial record whose original aggregate or
 * repository cannot be proved to match, or whose correction could not be
 * written, is refused without claiming `reconcileOnce`, so a later call retries
 * it.
 */
export function reconcileCall(input: CallReconciliation): boolean {
  const operation = context.getStore()?.operation;
  if (operation !== undefined) input = { ...input, operation };
  const at = input.at ?? currentMs();
  try {
    const caller = input.caller ?? currentCaller();
    const writer = context.getStore()?.writer;
    if (writer) {
      writer({ ...input, caller, once: input.reconcileOnce });
      return true;
    }
    const path = input.path ?? context.getStore()?.path ?? defaultLedgerPath();
    const opened = openDatabase({
      path,
      migrations: BUDGET_MIGRATIONS,
      busyMs: 0,
    });
    if (!opened.ok) {
      swallow(opened.failure, "reconcile the outbound cost ledger");
      return false;
    }
    try {
      return storeReconciliation(opened.value, input, caller, at);
    } finally {
      opened.value.run(`PRAGMA busy_timeout = ${SHARED_BUSY_MS}`);
    }
  } catch (error) {
    swallow(error, "reconcile the outbound cost ledger");
    return false;
  }
}

/** The records database's default wait for another writer. */
const SHARED_BUSY_MS = 10_000;

function writeCall(input: CallRecord, retryUntil: number): boolean {
  const operation = context.getStore()?.operation;
  if (operation !== undefined) input = { ...input, operation };
  const at = input.at ?? currentMs();
  // Local admission and accounting share the same lock. Retry accounting off
  // the request path while keeping the original attempt's timestamp.
  const retryBusy = (error: unknown): boolean => {
    if (
      performance.now() + CONTENTION_RECORD_RETRY_MS >= retryUntil ||
      !/^SQLITE_(BUSY|LOCKED)(_|$)/.test(errnoCode(error) ?? "")
    )
      return false;
    setTimeout(
      () => writeCall({ ...input, at }, retryUntil),
      CONTENTION_RECORD_RETRY_MS,
    );
    return true;
  };
  try {
    const caller = input.caller ?? currentCaller();
    const writer = context.getStore()?.writer;
    if (writer) {
      writer({ ...input, caller });
      return true;
    }
    const path = input.path ?? context.getStore()?.path ?? defaultLedgerPath();
    const opened = openDatabase({
      path,
      migrations: BUDGET_MIGRATIONS,
      busyMs: 0,
    });
    if (!opened.ok) {
      if (!retryBusy(opened.failure.cause))
        swallow(opened.failure, "the outbound cost ledger");
      return false;
    }
    // The connection is shared with the budget's own store: opening with no
    // wait must not leave that store's writes without their usual timeout.
    try {
      storeCall(opened.value, input, caller, at);
      return true;
    } finally {
      opened.value.run(`PRAGMA busy_timeout = ${SHARED_BUSY_MS}`);
    }
  } catch (error) {
    if (!retryBusy(error)) swallow(error, "write the outbound cost ledger");
    return false;
  }
}

/** The row these keys name, or none yet. */
function rowAt(db: Database, keys: (string | number)[]): RawRow | null {
  return db
    .query(
      "SELECT * FROM outbound_cost WHERE hour=? AND system=? AND credential=? AND operation=? AND caller=? AND unit=?",
    )
    .get(...keys) as RawRow | null;
}

/** What one record adds to its row. */
interface RowAddition {
  requests: number;
  cost: number;
  unknownCost: number;
  estimated: number;
  durationMs: number;
  failure?: FailureClass | null | undefined;
}

/** Add `part` to the row `keys` name. */
function addToRow(
  db: Database,
  keys: (string | number)[],
  part: RowAddition,
): void {
  const prior = rowAt(db, keys);
  const failures: Partial<Record<FailureClass, number>> = prior
    ? JSON.parse(prior.failures)
    : {};
  if (part.failure) failures[part.failure] = (failures[part.failure] ?? 0) + 1;
  db.query(
    "INSERT OR REPLACE INTO outbound_cost VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    ...keys,
    (prior?.requests ?? 0) + part.requests,
    (prior?.cost ?? 0) + part.cost,
    (prior?.unknown_cost ?? 0) + part.unknownCost,
    (prior?.estimated ?? 0) + part.estimated,
    (prior?.duration_ms ?? 0) + part.durationMs,
    JSON.stringify(failures),
  );
}

/** Accounting is best effort. A busy ledger cannot extend the call's deadline. */
function storeCall(
  db: Database,
  input: CallRecord,
  caller: string,
  at: number,
): void {
  const hour = Math.floor(at / HOUR) * HOUR;
  const unit = input.unit ?? "requests";
  const requests = positive(input.requests, 1);
  const cost = input.cost == null ? 0 : positive(input.cost);
  const unknown =
    (input.unknownCost === true || input.cost == null) && requests > 0 ? 1 : 0;
  const estimated = input.estimated ? 1 : 0;
  const duration = positive(input.durationMs);
  const keys: RowKeyTuple = [
    hour,
    input.system,
    input.credential,
    input.operation,
    caller,
    unit,
  ];
  const repository = input.repository?.trim().toLowerCase() ?? "";
  const cutoff = Math.ceil((at - LEDGER_RETENTION_MS) / HOUR) * HOUR;
  const prevCutoff = lastPrunedCutoff.get(db);
  const shouldPrune = prevCutoff === undefined || cutoff > prevCutoff;
  const wrote = inTransaction(
    db,
    () => {
      if (input.once !== undefined && !claimOnce(db, input.once, at))
        return false;
      if (shouldPrune) pruneLedgerHours(db, cutoff);
      if (input.once !== undefined)
        writeOnceRow(db, input.once, keys, repository);
      addToRow(db, keys, {
        requests,
        cost,
        unknownCost: unknown,
        estimated,
        durationMs: duration,
        failure: input.failure,
      });
      writeQuota(db, keys, input);
      writeNotModified(db, keys, input);
      writeRepository(db, keys, input, {
        requests,
        cost,
        unknownCost: unknown,
        notModified: positive(input.notModified),
      });
      return true;
    },
    0,
  );
  if (wrote) {
    if (shouldPrune) lastPrunedCutoff.set(db, cutoff);
    else if (prevCutoff !== undefined && hour < prevCutoff)
      lastPrunedCutoff.set(db, hour);
  }
}

/** Turn one unknown charge of the repository's row that outlived its aggregate into `deltaCost` more; whether the row held one to correct. */
function correctRepository(
  db: Database,
  keys: (string | number)[],
  repository: string,
  deltaCost: number,
): boolean {
  if (repository === "") return false;
  return (
    db
      .query(
        "UPDATE outbound_cost_repository SET cost = MAX(0, cost + ?), unknown_cost = unknown_cost - 1 WHERE hour=? AND system=? AND credential=? AND operation=? AND caller=? AND unit=? AND repository=? AND unknown_cost > 0",
      )
      .run(deltaCost, ...keys, repository).changes > 0
  );
}

function storeReconciliation(
  db: Database,
  input: CallReconciliation,
  caller: string,
  at: number,
): boolean {
  const hour = Math.floor(at / HOUR) * HOUR;
  const unit = input.unit ?? "requests";
  const newCost = input.cost == null ? 0 : positive(input.cost);
  const priorCost = positive(input.priorCost);
  const deltaCost = newCost - priorCost;
  const estimated = input.estimated ? 1 : 0;
  const keys: RowKeyTuple = [
    hour,
    input.system,
    input.credential,
    input.operation,
    caller,
    unit,
  ];
  const repository = input.repository?.trim().toLowerCase() ?? "";
  // Retention follows the current clock, not the hour corrected: a correction
  // can arrive long after the attempt it corrects, and an idle database keeps
  // an old newest row. An hour past retention is not recreated, whether or not
  // the initial record was claimed.
  const cutoff = Math.ceil((currentMs() - LEDGER_RETENTION_MS) / HOUR) * HOUR;
  const expired = hour < cutoff;
  let applied = false;
  const wrote = inTransaction(
    db,
    () => {
      if (hasOnce(db, input.reconcileOnce)) {
        applied = true;
        return false;
      }
      const prior = rowAt(db, keys);
      const initialAt = onceAt(db, input.initialOnce);
      const claimed = initialAt !== null;
      if (claimed) {
        // Only a matching aggregate and repository proof establishes that this
        // correction belongs to the row the initial record counted in. A
        // mismatched or unprovable identity is rejected without claiming
        // `reconcileOnce`, so a later call can retry with the original row.
        const owner =
          onceRow(db, input.initialOnce) ??
          historicalProcedureRow(db, input.initialOnce, initialAt);
        if (owner === null || !matchesOnceRow(owner, keys, repository))
          return false;
      }
      if (!claimed || prior === null) {
        // The initial key and its row are written together, so a claimed key
        // whose row is gone means the row was pruned or deleted. Past retention
        // write nothing, else write the correction whole, so the cost is not
        // lost. A repository row that outlived its aggregate still holds the
        // initial record, and is corrected rather than counted twice.
        if (expired) {
          claimOnce(db, input.reconcileOnce, at);
          applied = true;
          return false;
        }
        if (!claimed && !claimOnce(db, input.initialOnce, at)) return false;
        if (!claimed) writeOnceRow(db, input.initialOnce, keys, repository);
        claimOnce(db, input.reconcileOnce, at);
        addToRow(db, keys, {
          requests: positive(input.requests, 1),
          cost: newCost,
          unknownCost: 0,
          estimated,
          durationMs: positive(input.durationMs),
          failure: input.failure,
        });
        writeQuota(db, keys, input);
        writeNotModified(db, keys, input);
        if (!claimed || !correctRepository(db, keys, repository, deltaCost))
          writeRepository(db, keys, input, {
            requests: positive(input.requests, 1),
            cost: newCost,
            unknownCost: 0,
            notModified: positive(input.notModified),
          });
        applied = true;
        return true;
      }
      if (!claimOnce(db, input.reconcileOnce, at)) {
        applied = true;
        return false;
      }
      db.query(
        "UPDATE outbound_cost SET cost=?, unknown_cost=?, estimated=? WHERE hour=? AND system=? AND credential=? AND operation=? AND caller=? AND unit=?",
      ).run(
        Math.max(0, prior.cost + deltaCost),
        Math.max(0, prior.unknown_cost - 1),
        prior.estimated + estimated,
        ...keys,
      );
      if (repository !== "") {
        db.query(
          "UPDATE outbound_cost_repository SET cost = MAX(0, cost + ?), unknown_cost = MAX(0, unknown_cost - 1) WHERE hour=? AND system=? AND credential=? AND operation=? AND caller=? AND unit=? AND repository=?",
        ).run(deltaCost, ...keys, repository);
      }
      applied = true;
      return true;
    },
    0,
  );
  if (wrote) {
    const prevCutoff = lastPrunedCutoff.get(db);
    if (prevCutoff !== undefined && hour < prevCutoff)
      lastPrunedCutoff.set(db, hour);
  }
  return applied;
}
interface RawRow {
  hour: number;
  system: string;
  credential: string;
  operation: string;
  caller: string;
  unit: string;
  requests: number;
  cost: number;
  unknown_cost: number;
  estimated: number;
  duration_ms: number;
  failures: string;
  owner?: string | null;
  quota_window?: string | null;
  not_modified?: number | null;
}
/** The key of a row: its hour, system, credential, operation, caller and unit. */
type RowKeys = Pick<
  RawRow,
  "hour" | "system" | "credential" | "operation" | "caller" | "unit"
>;
function rowKey(row: RowKeys): string {
  return JSON.stringify([
    row.hour,
    row.system,
    row.credential,
    row.operation,
    row.caller,
    row.unit,
  ]);
}
/** The repositories' parts of the rows from `from` to `to`, by row key; none from a database that keeps none (`db` null). */
function repositoryParts(
  db: Database | null,
  from: number,
  to: number,
): Map<string, RepositoryPart[]> {
  const parts = new Map<string, RepositoryPart[]>();
  if (db === null) return parts;
  const rows = db
    .query(
      "SELECT * FROM outbound_cost_repository WHERE hour >= ? AND hour <= ? ORDER BY repository",
    )
    .all(from, to) as (RowKeys & {
    repository: string;
    requests: number;
    cost: number;
    unknown_cost: number;
    not_modified: number;
  })[];
  for (const row of rows) {
    const key = rowKey(row);
    const part: RepositoryPart = {
      repository: row.repository,
      requests: row.requests,
      cost: row.cost,
      unknownCost: row.unknown_cost,
      notModified: row.not_modified,
    };
    const kept = parts.get(key);
    if (kept === undefined) parts.set(key, [part]);
    else kept.push(part);
  }
  return parts;
}
/** Read without creating or migrating a database; absent storage is an empty report. */
export function ledgerReport(
  opts: { since?: number; until?: number; caller?: string; path?: string } = {},
): LedgerReport {
  const path = opts.path ?? context.getStore()?.path ?? defaultLedgerPath();
  const opened = openReadOnly({ path, migrations: BUDGET_MIGRATIONS });
  if (!opened.ok) {
    swallow(opened.failure, "read the outbound cost ledger");
    return { rows: [], balances: [], unavailable: true };
  }
  if (opened.value === null) return { rows: [], balances: [] };
  const db = opened.value.db;
  try {
    const until = opts.until ?? currentMs();
    const since = Math.max(
      opts.since ?? until - 24 * HOUR,
      until - LEDGER_RETENTION_MS,
    );
    const hasLedger =
      db
        .query(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_cost'",
        )
        .get() !== null;
    const has = (table: string) =>
      db
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(table) !== null;
    // A database an earlier copy created has no quota table, nor a count of
    // not-modified answers: its rows name no owner or window, which a reader
    // infers, and count no 304 answers.
    const beside = (table: string, alias: string) =>
      has(table)
        ? ` LEFT JOIN ${table} ${alias} ON ${alias}.hour=c.hour AND ${alias}.system=c.system AND ${alias}.credential=c.credential AND ${alias}.operation=c.operation AND ${alias}.caller=c.caller AND ${alias}.unit=c.unit`
        : "";
    const quotaJoin = beside("outbound_cost_quota", "q");
    const notModifiedJoin = beside("outbound_cost_not_modified", "n");
    const quota = `SELECT c.*, ${
      quotaJoin === ""
        ? "NULL AS owner, NULL AS quota_window"
        : "q.owner AS owner, q.quota_window AS quota_window"
    }, ${
      notModifiedJoin === "" ? "NULL" : "n.not_modified"
    } AS not_modified FROM outbound_cost c${quotaJoin}${notModifiedJoin}`;
    const rows = hasLedger
      ? (db
          .query(
            `${quota} WHERE c.hour >= ? AND c.hour <= ? ORDER BY c.hour,c.system,c.operation,c.caller`,
          )
          .all(
            Math.floor(since / HOUR) * HOUR,
            Math.floor(until / HOUR) * HOUR,
          ) as RawRow[])
      : [];
    const parts = repositoryParts(
      has("outbound_cost_repository") ? db : null,
      Math.floor(since / HOUR) * HOUR,
      Math.floor(until / HOUR) * HOUR,
    );
    // The owners the machine knows for credentials, for rows that name none.
    const owners = new Map(
      has("github_owner")
        ? (
            db
              .query(
                "SELECT credential, owner FROM github_owner WHERE credential IN (SELECT value FROM json_each(?))",
              )
              .all(
                JSON.stringify([...new Set(rows.map((r) => r.credential))]),
              ) as {
              credential: string;
              owner: string;
            }[]
          ).map((r) => [r.credential, r.owner])
        : [],
    );
    const balances = (
      db.query("SELECT key,value FROM tracker_budget").all() as {
        key: string;
        value: string;
      }[]
    ).flatMap((r) => {
      const record = parseRecord(r.value);
      return record === null
        ? []
        : [{ key: r.key, system: r.key.split(":")[0] ?? r.key, record }];
    });
    return {
      rows: rows
        .filter((r) => opts.caller === undefined || r.caller === opts.caller)
        .map(
          ({
            unknown_cost,
            duration_ms,
            failures,
            owner,
            quota_window,
            not_modified,
            ...row
          }) => ({
            ...row,
            notModified: not_modified ?? 0,
            unknownCost: unknown_cost,
            durationMs: duration_ms,
            failures: JSON.parse(failures),
            owner: owner ?? owners.get(row.credential) ?? null,
            window: quota_window ?? null,
            repositories: parts.get(rowKey(row)) ?? [],
          }),
        ),
      balances,
    };
  } catch (error) {
    swallow(error, "read the outbound cost ledger");
    return { rows: [], balances: [], unavailable: true };
  } finally {
    db.close();
  }
}
