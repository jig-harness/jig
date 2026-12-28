import { PostgresFailure } from "./postgres/failure.ts";
import { Database, SQLiteError } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import { addedPartitionKind } from "../recovery-log/integrity.ts";
import { syncDirectory } from "../recovery-log/sqlite-place.ts";
import { openAlone } from "./alone.ts";
import { rewriteFlushed, walPath } from "./disk-flush.ts";
import type { SpendCaps } from "./launch-spend.ts";
import { requireHubSchema } from "./schema.ts";
import { endStatements } from "./statements.ts";
import { BACKUP_APPLICATION_ID } from "./version.ts";

export interface ListenerStorageConfig {
  /** The SQLite file, or without one the path that the Hub's own files beside
   * its PostgreSQL database begin with. */
  readonly databasePath: string;
  readonly postgres?: { readonly url: string };
  /** How long opening the SQLite file waits for another program's lock, or as
   * long as every later statement. */
  readonly openWaitMs?: number;
  readonly instance: {
    readonly instanceId: string;
    readonly generation: number;
    readonly manifestDigest: string;
  };
  /** The IDs of the repositories and teams that a named registry binds. What
   * the store holds of them decides nothing. */
  readonly registrySources?: readonly string[];
  /** The labels that make the Hub offer an issue. Taking one off withdraws the
   * start. */
  readonly pickupLabels?: readonly string[];
  /** The repositories the Hub is configured for, by stable ID and by the
   * lower-case `owner/name` an offer names. */
  readonly repositories?: readonly ConfiguredRepository[];
  /** Whether a stored claim key of a tracker assignment names its source
   * instance. Both forms are read either way. */
  readonly sourceInstanceClaimKeys?: boolean;
  /** The spend caps of metered accounts, by the account's public name. */
  readonly spendCaps?: SpendCaps;
}

/** How long a statement waits for another program's lock. */
export const LOCK_WAIT_MS = 1_000;

export type ClaimKeyConfig = Pick<
  ListenerStorageConfig,
  "sourceInstanceClaimKeys"
>;

export interface ConfiguredRepository {
  readonly repositoryId: string;
  readonly repoId: string;
}

export type StorageRefusal =
  | "busy"
  | "recovery-paused"
  | "deadline-passed"
  | "quarantine-active"
  | "key-reused"
  | "lease-expired"
  | "attempt-closed"
  | "already-consumed"
  | "reservation-expired"
  | "grant-stale"
  | "lease-lost"
  | "reconciliation-proof-invalid"
  | "escalation-required"
  | "effect-forbidden"
  | "proposal-mismatch"
  | "evidence-purged"
  | "not-found"
  | "missing-partition"
  | "revision-conflict"
  | "stale-revision"
  | "exclusive-target-conflict"
  /** A metered account has no room left for one more run. */
  | "spend-cap"
  | "stale-evidence"
  /** A change of the source was announced, and nobody has read yet what it is. */
  | "evidence-unread"
  | "scan-boundary-expired"
  | "grant-unavailable"
  | "work-completed"
  | "publication-unsettled"
  | "retry-issue-closed"
  | "retry-no-attempt"
  | "retry-slot-available"
  | "work-unavailable"
  | "work-held"
  | "reviewer-silent"
  /** The hold or stop that a release names is not in force any more. */
  | "hold-ended"
  /** A release names no hold, so it lifts none. */
  | "hold-unnamed"
  /** A retry names no attempt, so it grants none. */
  | "attempt-unnamed"
  | "already-offered"
  | "already-published"
  /** A pull request that its forge says closes the issue may still land. */
  | "pull-open"
  | "attempts-exhausted"
  | "already-claimed"
  | "lease-unavailable"
  | "person-required"
  | "rate-limited"
  | "outside-scope"
  | "owner-ineligible"
  | "invalid-cursor"
  | "host-conflict"
  | "credential-revoked"
  | "incarnation-fenced"
  /** A rollout or a revocation does not allow the host's packages. */
  | "combination-refused"
  /** A rollout decision that cannot be made now. It says why. */
  | "rollout-refused";

/** Closed error classes thrown by the SQLite Hub storage adapter.
 * - `invalid-input`: caller supplied arguments outside the storage contract.
 * - `invalid-database`: database verification failed, stored records violate
 *   Hub invariants, or SQLite reported database corruption.
 * - `storage-error`: non-contention SQLite or driver failure (constraints,
 *   I/O, read-only database, full disk, closed connection, or contention on a
 *   read method that does not return a `Decision`). */
export type HubStorageErrorCode =
  | "invalid-input"
  | "invalid-database"
  | "storage-error";

export class HubStorageError extends Error {
  readonly code: HubStorageErrorCode;

  constructor(
    code: HubStorageErrorCode,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = "HubStorageError";
    this.code = code;
  }
}

export class ForeignInstance extends HubStorageError {
  constructor() {
    super("invalid-database", "Hub instance identity mismatch");
  }
}

/** A damaged record that many items share, such as a repository's policy. None
 * of them can be shown as the damaged one. */
export class DamagedSharedRecord extends HubStorageError {
  constructor(cause: Error) {
    const code = cause instanceof HubStorageError ? cause.code : undefined;
    super(code ?? "storage-error", cause.message, { cause });
  }
}

/** SQLite found pages or an index that do not fit the rest of the file. */
export class DamagedDatabase extends HubStorageError {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super("invalid-database", message, options);
  }
}

export type Decision =
  | { readonly ok: true; readonly changed: boolean }
  | { readonly ok: false; readonly code: Exclude<StorageRefusal, "busy"> }
  | {
      readonly ok: false;
      readonly code: "busy";
      /** On SQLite only. */
      readonly sqliteErrno?: number;
      readonly sqliteCode?: string;
      /** On PostgreSQL only. */
      readonly postgresCode?: string;
      readonly cause?: unknown;
    };

export type Queries = Pick<ReturnType<typeof drizzle>, "all" | "run"> & {
  /** Answers that hold for as long as this reader stays at one position. Only
   * a reader that is pinned to a position has it. They are stored facts and
   * carry no viewer's rights. */
  readonly pinned?: Map<string, unknown>;
  /** Only `forLists` sets it: this connection passes over a damaged record that
   * the row of its own item tells of. It goes on at the same position after the
   * statement that failed, which PostgreSQL needs. */
  readonly passOver?: () => void;
};

export const changed = { ok: true, changed: true } as const satisfies Decision;
export const unchanged = {
  ok: true,
  changed: false,
} as const satisfies Decision;
export function refuse<Code extends Exclude<StorageRefusal, "busy">>(
  code: Code,
) {
  return { ok: false, code } as const;
}

export function first<T>(db: Queries, query: SQL): T | undefined {
  return db.all<T>(query)[0];
}

function integer(
  value: unknown,
  field: string,
  minimum: number,
  code: "invalid-input" | "invalid-database",
  label: string,
): number {
  const number = typeof value === "bigint" ? Number(value) : value;
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < minimum
  )
    throw new HubStorageError(code, `${label}: ${field}`);
  return number;
}

export function safeInteger(
  value: unknown,
  field: string,
  minimum = 0,
): number {
  return integer(value, field, minimum, "invalid-input", "invalid Hub integer");
}

/** Validate an integer decoded from a stored database row. */
export function storedInteger(
  value: unknown,
  field: string,
  minimum = 0,
): number {
  return integer(
    value,
    field,
    minimum,
    "invalid-database",
    "invalid stored Hub integer",
  );
}

export function isIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\0") &&
    value.isWellFormed()
  );
}

export function identifier(value: string): string {
  if (!isIdentifier(value))
    throw new HubStorageError("invalid-input", "invalid Hub identifier");
  return value;
}

/** Validate an identifier decoded from a stored database row. */
export function storedIdentifier(value: string): string {
  if (!isIdentifier(value))
    throw new HubStorageError(
      "invalid-database",
      "invalid stored Hub identifier",
    );
  return value;
}

export function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function orderedPartitions(partitions: readonly string[]): string[] {
  const keys = new Set(partitions.map(identifier));
  const ordered = ["directory", "work"].filter((p) => keys.delete(p));
  return [...ordered, ...[...keys].sort(compareBytes)];
}

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Check storage classes and ranges on the original SQLite values. */
function verifyIntegers(db: Database) {
  const tables = db
    .query<{ name: string }, []>(
      "SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'",
    )
    .all();
  for (const { name } of tables) {
    const columns = db
      .query<{ name: string }, [string]>(
        "SELECT name FROM pragma_table_info(?) WHERE upper(type) IN ('INTEGER','BIGINT')",
      )
      .all(name);
    if (!columns.length) continue;
    const checks = columns.map(({ name }) => {
      const col = quote(name);
      return `(${col} IS NOT NULL AND (typeof(${col}) <> 'integer' OR ${col} NOT BETWEEN -9007199254740991 AND 9007199254740991))`;
    });
    const row = db
      .query<unknown, []>(
        `SELECT ${checks.join(",")} FROM ${quote(name)} WHERE ${checks.join(" OR ")} LIMIT 1`,
      )
      .values()[0];
    const invalid = row?.findIndex((found) => Number(found) === 1);
    if (invalid !== undefined && invalid >= 0)
      throw new HubStorageError(
        "invalid-database",
        `invalid Hub integer: ${name}.${columns[invalid]?.name}`,
      );
  }
}

/** Refuse a database without its first partitions, or with one whose name is
 * not of its kind. */
export function requirePartitions(
  heads: readonly { readonly p: string; readonly kind: string }[],
) {
  for (const key of ["directory", "work"])
    if (!heads.some((head) => head.p === key && head.kind === key))
      throw new HubStorageError("invalid-database", `missing ${key} partition`);
  for (const { p, kind } of heads) {
    if (kind === "directory" || kind === "work") continue;
    if (addedPartitionKind(p) !== kind)
      throw new HubStorageError(
        "invalid-database",
        `invalid ${kind} partition identity`,
      );
  }
}

function verifyDatabase(
  db: Database,
  pin: ListenerStorageConfig["instance"],
  applicationId?: number,
) {
  requireHubSchema(db, applicationId);
  const root = db
    .query<
      { instance_id: string; generation: bigint; manifest_digest: string },
      []
    >(
      "SELECT instance_id,generation,manifest_digest FROM instance_root WHERE singleton=1",
    )
    .get();
  if (
    !root ||
    root.instance_id !== pin.instanceId ||
    // Each restore moves the stored generation past the provisioned one. The
    // recovery compares it with the independent log.
    safeInteger(root.generation, "instance_root.generation", 1) <
      pin.generation ||
    root.manifest_digest !== pin.manifestDigest
  )
    throw new ForeignInstance();
  const heads = db
    .query<{ p: string; kind: string }, []>("SELECT p,kind FROM partition_head")
    .all();
  requirePartitions(heads);
  if (db.query("PRAGMA main.encoding").values()[0]?.[0] !== "UTF-8")
    throw new HubStorageError(
      "invalid-database",
      "Hub SQLite requires UTF-8 encoding",
    );
  verifyIntegers(db);
  if (db.query("PRAGMA main.foreign_key_check").get())
    throw new HubStorageError(
      "invalid-database",
      "Hub SQLite foreign key violation",
    );
}

function unwrapSqlite(error: unknown): SQLiteError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    if (current instanceof SQLiteError) return current;
    current = current.cause;
  }
  return undefined;
}

function drizzleCause(error: unknown): Error | undefined {
  if (!(error instanceof Error) || !(error.cause instanceof Error))
    return undefined;
  return error.name === "DrizzleError" ||
    error.constructor?.name === "DrizzleQueryError"
    ? error.cause
    : undefined;
}

function nativeDriverError(error: unknown): unknown {
  return unwrapSqlite(error) ?? drizzleCause(error) ?? error;
}

/** The failure when SQLite says that the file itself is damaged. */
function damage(native: unknown): HubStorageError | undefined {
  if (!(native instanceof SQLiteError)) return undefined;
  const primary = native.errno & 0xff;
  // SQLITE_CORRUPT (11) and SQLITE_NOTADB (26) indicate damaged storage.
  return primary === 11 || primary === 26
    ? new DamagedDatabase(native.message || "Hub SQLite database is corrupt", {
        cause: native,
      })
    : undefined;
}

export function storageFailure(error: unknown): HubStorageError {
  if (error instanceof HubStorageError) return error;
  const native = nativeDriverError(error);
  const damaged = damage(native);
  if (damaged) return damaged;
  return new HubStorageError(
    "storage-error",
    native instanceof Error && native.message
      ? native.message
      : "Hub SQLite storage failure",
    { cause: native },
  );
}

export function readQuery<T>(read: () => T): T {
  try {
    return measureLoopWork(read);
  } catch (error) {
    throw storageFailure(error);
  }
}

/** PostgreSQL's codes for a stored text that is no JSON. */
const UNPARSED: readonly string[] = ["22P02", "22P05"];

/** Whether a stored record of one item can't be decoded: its text doesn't parse, or the
 * Hub's own decoder refuses what it says. The store itself has answered. A full
 * disk, a lost connection, a damaged file or a wrong statement is none, and
 * neither is a record that many items share. */
export function isUnreadableRecord(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    if (current instanceof DamagedSharedRecord) return false;
    // SQLite has the same code, 1, for a mistake in the statement.
    if (current instanceof SQLiteError)
      return current.errno === 1 && current.message === "malformed JSON";
    if (current instanceof PostgresFailure)
      return UNPARSED.includes(current.code);
    // Its subclasses are about the whole database.
    if (current instanceof HubStorageError && current.code !== "storage-error")
      return (
        current.code === "invalid-database" &&
        current.constructor === HubStorageError
      );
    current = current.cause;
  }
  return false;
}

/** Read what is not about one item. Its damage ends the whole read. */
export function sharedRecord<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw isUnreadableRecord(error)
      ? new DamagedSharedRecord(error as Error)
      : error;
  }
}

/** Whether a total can't be told because a record is damaged, one of an item or
 * one that many share. */
export function isDamagedRecord(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    if (current instanceof DamagedSharedRecord) return true;
    current = current.cause;
  }
  return isUnreadableRecord(error);
}

/** The connection of the lists: Work, its snapshot, the active work and the
 * Inbox. Every other connection is strict, so a total, a kept index, a command
 * or an offer fails on a damaged record. It has pins of its own, because an
 * answer that left something out must never reach a strict read. */
export const forLists = (db: Queries, goOn: () => void): Queries => ({
  ...db,
  passOver: goOn,
});

/** Whether this is a connection of the lists. */
export const isForLists = ({ passOver }: Queries): boolean =>
  passOver !== undefined;

/** A stored document. In a list, NULL where its text does not parse. */
export const jsonIn = (lists: boolean, column: SQL): SQL =>
  lists ? sql`CASE WHEN json_valid(${column}) THEN ${column} END` : column;

/** Matches a document that does not parse, in a list. A strict statement goes
 * on to read it and fails. */
export const damagedJson = (lists: boolean, column: SQL): SQL =>
  lists ? sql`NOT json_valid(${column})` : sql`1=0`;

function databaseFailure(error: unknown): HubStorageError {
  if (error instanceof HubStorageError) {
    if (error.code === "invalid-input")
      // Stored values are validated during verification; a rejection there
      // means the database is invalid, not the caller's arguments.
      return new HubStorageError("invalid-database", error.message, {
        cause: error,
      });
    return error;
  }
  const native = nativeDriverError(error);
  const damaged = damage(native);
  if (damaged) return damaged;
  if (native instanceof SQLiteError)
    return new HubStorageError(
      "storage-error",
      native.message || "Hub SQLite storage failure",
      { cause: native },
    );
  return new HubStorageError(
    "invalid-database",
    native instanceof Error && native.message
      ? native.message
      : "invalid Hub database",
    { cause: native },
  );
}

function provisionedPath(databasePath: string): string {
  let provisioned = false;
  try {
    provisioned = isAbsolute(databasePath) && statSync(databasePath).isFile();
  } catch (error) {
    throw new HubStorageError(
      "invalid-database",
      "Hub SQLite requires a provisioned absolute database path",
      { cause: error },
    );
  }
  if (!provisioned)
    throw new HubStorageError(
      "invalid-database",
      "Hub SQLite requires a provisioned absolute database path",
    );
  return databasePath;
}

/** Verify the stored identity without changing the file or its log. */
export function verifyStored(config: ListenerStorageConfig) {
  readStored(config, () => undefined);
}

/** Verify a database and read from it, without changing the file, its log or
 * a lock that its writer sees. A copy can be read without the log beside it. */
export function readStored<T>(
  { databasePath, instance, openWaitMs = LOCK_WAIT_MS }: ListenerStorageConfig,
  read: (db: Queries) => T,
  copy?: { readonly backup: boolean },
): T {
  let sqlite: Database | undefined;
  try {
    const path = provisionedPath(databasePath);
    sqlite = copy
      ? openAlone(path)
      : new Database(path, {
          readonly: true,
          strict: true,
          safeIntegers: true,
        });
    const stored = sqlite;
    if (!copy) stored.run(`PRAGMA busy_timeout=${openWaitMs}`);
    return stored
      .transaction(() => {
        verifyDatabase(
          stored,
          instance,
          copy?.backup ? BACKUP_APPLICATION_ID : undefined,
        );
        return read(drizzle(stored));
      })
      .deferred();
  } catch (error) {
    throw databaseFailure(error);
  } finally {
    sqlite?.close();
  }
}

/** Make every commit in the write-ahead log durable. Call this first on a
 * connection that can fold the log into the main file, which closing it does
 * too. An earlier process may have ended after a flush that failed: what it
 * wrote last can be read and is on no disk, and a power cut during the fold
 * would leave the main file with pages that nothing completes. A flush that
 * fails later, in another program, is reported to this connection as well: it
 * has the log open by then, and SQLite flushes the log before each fold.
 * When this throws, `writer` is closed. */
export function settleLog(
  writer: Database,
  databasePath: string,
  waitMs = LOCK_WAIT_MS,
) {
  // The last connection to close folds the log if it can write. This one
  // cannot, and it closes last, so a disk that still refuses changes nothing.
  using keeper = new Database(databasePath, { readonly: true });
  try {
    keeper.run(`PRAGMA busy_timeout=${waitMs}`);
    using look = keeper.prepare("SELECT 1 FROM main.sqlite_schema");
    look.get();
    writer.run(`PRAGMA busy_timeout=${waitMs}`);
    // No other program writes to the log meanwhile.
    writer.run("BEGIN IMMEDIATE");
    rewriteLog(walPath(databasePath));
    writer.run("ROLLBACK");
  } catch (error) {
    writer.close();
    throw error;
  }
}

function rewriteLog(log: string) {
  if (!statSync(log, { throwIfNoEntry: false })?.size) return;
  try {
    rewriteFlushed(log);
    syncDirectory(log);
  } catch (cause) {
    throw new HubStorageError(
      "storage-error",
      "The disk did not take the database's write-ahead log",
      { cause },
    );
  }
}

export function connect(config: ListenerStorageConfig) {
  const { databasePath, instance, openWaitMs = LOCK_WAIT_MS } = config;
  identifier(instance.instanceId);
  identifier(instance.manifestDigest);
  safeInteger(instance.generation, "pinned generation", 1);
  const path = provisionedPath(databasePath);
  let sqlite: Database;
  try {
    sqlite = new Database(path, {
      readwrite: true,
      strict: true,
      safeIntegers: true,
    });
  } catch (error) {
    throw databaseFailure(error);
  }
  endStatements(sqlite);
  try {
    settleLog(sqlite, path, openWaitMs);
    sqlite.exec(
      `PRAGMA busy_timeout=${openWaitMs}; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL`,
    );
    sqlite
      .transaction(() => {
        try {
          verifyDatabase(sqlite, instance);
        } catch (error) {
          throw databaseFailure(error);
        }
      })
      .deferred();
    if (sqlite.query("PRAGMA main.journal_mode=WAL").values()[0]?.[0] !== "wal")
      throw new HubStorageError(
        "invalid-database",
        "Hub SQLite requires write-ahead logging",
      );
    if (
      sqlite.query("PRAGMA foreign_keys").values()[0]?.[0] !== 1n ||
      sqlite.query("PRAGMA main.synchronous").values()[0]?.[0] !== 2n
    )
      throw new HubStorageError(
        "invalid-database",
        "Hub SQLite connection settings did not take effect",
      );
    // A Hub that serves stands still while it waits.
    sqlite.run(`PRAGMA busy_timeout=${LOCK_WAIT_MS}`);
    return { sqlite, db: drizzle(sqlite) };
  } catch (error) {
    sqlite.close();
    throw databaseFailure(error);
  }
}

const NO_LOCK = sql``;

function readHeadQuery(db: Queries, key: string, lock = NO_LOCK) {
  const row = first<{
    applied_seq: bigint;
    op_id: string | null;
    entry_digest: string | null;
  }>(
    db,
    sql`SELECT applied_seq,op_id,entry_digest FROM partition_head WHERE p=${key} COLLATE BINARY${lock}`,
  );
  return (
    row && {
      sequence: storedInteger(row.applied_seq, "partition_head.applied_seq"),
      operationId: row.op_id,
      entryDigest: row.entry_digest,
    }
  );
}

export function readHead(db: Queries, partition: string) {
  const key = identifier(partition);
  return readQuery(() => readHeadQuery(db, key));
}

/** The head of `partition`, once every partition it locks has one. */
export function lockedHead(
  db: Queries,
  partition: string,
  alsoLock: readonly string[],
) {
  for (const key of orderedPartitions([partition, ...alsoLock])) {
    if (!readHead(db, key)) return undefined;
  }
  return readHead(db, partition);
}

class NoChange extends Error {
  readonly result: Decision;

  constructor(result: Decision) {
    super("Hub decision made no change");
    this.result = result;
  }
}

export type Mutate<Result = Decision> = (
  partition: string,
  alsoLock: readonly string[],
  decide: (tx: Queries) => Decision,
) => Result;

export function contention(error: unknown): Decision | undefined {
  const native = nativeDriverError(error);
  if (!(native instanceof SQLiteError)) return undefined;
  const primary = native.errno & 0xff;
  // SQLite puts the primary result in the low byte of an extended result.
  if (primary !== 5 && primary !== 6) return undefined;
  const refusal: Decision = {
    ok: false,
    code: "busy",
    sqliteErrno: native.errno,
    ...(native.code === undefined ? {} : { sqliteCode: native.code }),
  };
  // Keep the native failure (message, stack and outer query) reachable for
  // diagnostics without changing the refusal's serialized shape.
  Object.defineProperty(refusal, "cause", { value: error, enumerable: false });
  return refusal;
}

/** What a decision needs from the engine that stores it. */
export interface StoreEngine {
  /** Commit what `decide` wrote, or leave nothing of it when it throws. */
  transaction<Result>(decide: (tx: Queries) => Result): Result;
  /** Ends the read of a partition head and locks the row. */
  readonly headLock: SQL;
  /** The refusal that stands for an engine's error, if one does. */
  refusal(error: unknown): Decision | undefined;
}

/** SQLite's writer lock covers all partitions, so a head needs none. */
export const gatedWriter = (db: ReturnType<typeof drizzle>): Mutate =>
  storeWriter({
    transaction: (decide) => db.transaction(decide, { behavior: "immediate" }),
    headLock: NO_LOCK,
    refusal: contention,
  });

/** Take the existing partition heads in one order, so that two writers on a
 * row-locking store never wait for each other. */
export function storeWriter(engine: StoreEngine): Mutate {
  return (partition, alsoLock, decide) => {
    const ordered = orderedPartitions([partition, ...alsoLock]);
    try {
      return engine.transaction((tx) => {
        if (first(tx, sql`SELECT 1 FROM recovery_position`))
          return refuse("recovery-paused");
        let sequence: number | undefined;
        for (const key of ordered) {
          const head = readHeadQuery(tx, key, engine.headLock);
          if (!head) return refuse("missing-partition");
          if (key === partition) sequence = head.sequence;
        }
        const result = decide(tx);
        if (!result.ok || !result.changed) throw new NoChange(result);
        const next = storedInteger(
          (sequence ?? Number.NaN) + 1,
          "next partition sequence",
        );
        tx.run(
          sql`UPDATE partition_head SET applied_seq=${next},op_id=${randomUUID()},entry_digest=NULL WHERE p=${partition}`,
        );
        return result;
      });
    } catch (error) {
      if (error instanceof NoChange) return error.result;
      const refusal = engine.refusal(error);
      if (refusal) return refusal;
      throw storageFailure(error);
    }
  };
}
