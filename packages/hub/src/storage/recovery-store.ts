// Scope: what the coordinator and a recovery need from the engine that holds the
// Hub's store. One coordinator serves both engines (ADR-0016, 2026-12-23).
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { SQL } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  contention,
  type Decision,
  type Queries,
  type StorageRefusal,
} from "./connection.ts";
import { UnflushedCommit } from "./disk-flush.ts";
import { runCommits } from "./origin.ts";
import { openSqlite } from "./sqlite-reader.ts";
import { recoveryRows, type RowWrite } from "./row-changes.ts";

type Refusal = Extract<Decision, { ok: false }>;

/** A reader of its own, which can hold one moment over several turns. */
export interface StoreReader {
  readonly db: Queries;
  /** The rows of a query one after another, where the engine can. */
  rows<Row>(query: SQL): Iterable<Row>;
  close(): void;
}

/** What every commit of one run goes through. */
export interface RunCommits {
  /** Whether this is still the database that the run's last commit left. */
  unchanged(): boolean;
  isLogFull(): boolean;
  foldFullLog(): void;
  /** Commit the open transaction before the Hub serves, and return its number
   * in this run. When it throws, the transaction left nothing. */
  commit(): number;
  /** The same once the Hub serves, without holding up its reads while the disk
   * is slow. `committed` runs in the caller's turn, as soon as readers see the
   * commit. The promise settles once the commit is durable. It rejects with
   * `UnflushedCommit` when nobody can say so, and with anything else when the
   * transaction left nothing. `ends` says that the run makes no other commit,
   * so the next start folds the log. */
  commitServing(
    committed?: (commits: number) => void,
    ends?: boolean,
  ): Promise<number>;
}

/** Make the last commit of a run and `record` its number. That starts as soon as
 * the commit stands, and both then wait for the disk, so a stop that is killed
 * while it waits has recorded its end. */
export async function endRun<T>(
  run: Pick<RunCommits, "commitServing">,
  record: (commits: number) => Promise<T>,
): Promise<T> {
  const recorded = Promise.withResolvers<T>();
  const commit = run.commitServing(
    (commits) => recorded.resolve(record(commits)),
    true,
  );
  // A commit that left nothing has no number to record.
  commit.catch(recorded.reject);
  // The caller closes both files next, so neither may still flush.
  const [committed, ended] = await Promise.allSettled([
    commit,
    recorded.promise,
  ]);
  if (committed.status === "rejected") throw committed.reason;
  if (ended.status === "rejected") throw ended.reason;
  return ended.value;
}

export interface RecoveryStore {
  /** The writer's own connection, inside its transaction and outside it. */
  readonly db: Queries;
  /** Sees committed rows only. */
  readonly read: Queries;
  /** Open a transaction that keeps every other writer out. */
  begin(): void;
  readonly isOpen: boolean;
  /** Leave nothing of the open transaction. */
  rollback(): void;
  readonly run: RunCommits;
  /** Write back what an entry recorded. */
  apply(partition: string, payload: Uint8Array): void;
  writes(partition: string, payload: Uint8Array): readonly RowWrite[];
  /** Record from now on what each decision writes. Called once, and before
   * the first decision. */
  capture(): (partition: string) => (discarded?: bigint) => Uint8Array;
  /** The recovery is over and the Hub serves from here on. */
  serve(): void;
  openReader(): StoreReader;
  /** The refusal that stands for an engine's error, if one does. */
  refusal(error: unknown): Refusal | undefined;
  close(): void;
}

export function isPaused(refusal: { readonly code: StorageRefusal }): boolean {
  return refusal.code === "recovery-paused";
}

/** The entry of a write that may stand although it failed: one that had begun
 * to be durable, or a commit that nobody saw reach the disk. */
export function unsureCommit<Entry>(
  error: unknown,
  durable: { readonly entry: Entry | undefined } | undefined,
): { readonly entry: Entry | undefined } | undefined {
  return error instanceof UnflushedCommit
    ? (durable ?? { entry: undefined })
    : durable;
}

const dialect = new SQLiteSyncDialect();

/** The store in a SQLite file that `connect` opened and checked. */
export function sqliteStore(
  databasePath: string,
  { sqlite, db }: { readonly sqlite: Database; readonly db: Queries },
  fence: number,
  main: Parameters<typeof runCommits>[3],
): RecoveryStore {
  // Bun SQLite is synchronous. A busy wait could stall an in-process writer
  // awaiting the anchor. Refuse contention before append and let it finish.
  sqlite.run("PRAGMA busy_timeout=0");
  const reader = openSqlite(databasePath);
  const close = () => {
    // The last connection to close folds the log if it can write. The reader
    // cannot, so the next start does it, after `settleLog`: the last commit
    // may be on no disk.
    sqlite.close();
    reader.close();
  };
  let run: ReturnType<typeof runCommits>;
  let rows: ReturnType<typeof recoveryRows>;
  try {
    // From its first read on it keeps `sqlite` from being the last to close.
    // That is before the first fold: Linux reports a flush that failed in
    // another program once, so after a fold that failed the next would succeed.
    reader.prepare("SELECT 1 FROM main.sqlite_schema").get();
    run = runCommits(sqlite, databasePath, fence, main);
    rows = recoveryRows(sqlite);
  } catch (error) {
    close();
    throw error;
  }
  return {
    db,
    read: drizzle(reader),
    begin: () => void sqlite.run("BEGIN IMMEDIATE"),
    get isOpen() {
      return sqlite.inTransaction;
    },
    rollback: () => void sqlite.run("ROLLBACK"),
    run,
    apply: rows.apply,
    writes: rows.writes,
    capture: rows.capture,
    serve: run.serve,
    openReader() {
      const own = openSqlite(databasePath);
      return {
        db: drizzle(own),
        rows<Row>(query: SQL) {
          const { sql, params } = dialect.sqlToQuery(query);
          return own
            .query<Row, SQLQueryBindings[]>(sql)
            .iterate(...(params as SQLQueryBindings[]));
        },
        close: () => own.close(),
      };
    },
    refusal: (error) => {
      const refused = contention(error);
      return refused?.ok === false ? refused : undefined;
    },
    close() {
      run.close();
      close();
    },
  };
}
