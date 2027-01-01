// Scope: the database of one Hub, whichever engine keeps it, for the program
// that provisions, checks, rehearses and recovers it.
import { existsSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import type { RecordedRun, RecoveryResult } from "../recovery-log/port.ts";
import {
  connect,
  type ListenerStorageConfig,
  type Queries,
  readStored,
  verifyStored,
} from "./connection.ts";
import { inspectDatabase, sameDatabase } from "./origin.ts";
import { requireRoomFor } from "./room.ts";
import { postgresDatabase } from "./postgres/database.ts";
import {
  isProvisioned,
  isUnused,
  needsUpgrade,
  provision,
  startupSnapshot,
} from "./program.ts";
import type { HubRecoveryOptions } from "./recover.ts";
import { recoverHubStorage } from "./recovered.ts";
import { type Rehearsed, rehearseRecovery } from "./rehearsal.ts";

/** `numbers` goes into a statement that gives the rows their numbers itself. */
export type Fill = (db: Queries, numbers: SQL) => void;

export interface HubDatabase {
  /** Make it, finish it or upgrade it. A foreign one is refused. */
  provision(): Promise<void>;
  /** Whether `provision` would change a database that a Hub may have served
   * from. A foreign one is refused. This only looks. */
  needsUpgrade(): Promise<boolean>;
  /** Whether provisioning ran to its end. */
  isProvisioned(): Promise<boolean>;
  /** Whether it says itself that only a restore may open it. */
  isCopy(): Promise<boolean>;
  /** Refuse a foreign or damaged one. */
  verify(): Promise<void>;
  /** Whether no Hub ever served from it. */
  isUnused(): Promise<boolean>;
  /** The fence of the last run that wrote here, or zero. */
  lastFence(): Promise<number>;
  /** Whether the last run of the log wrote this very database. */
  isLastRuns(recorded: RecordedRun | undefined): Promise<boolean>;
  /** The session of a server that holds the lock on the decisions, or `known`
   * while that session is there. A file has none. */
  decider(known?: string): Promise<string | undefined>;
  /** Refuse while a transaction of another session decides. */
  requireUndecided(): Promise<void>;
  /** Read at one moment. */
  read<Result>(read: (db: Queries) => Result): Promise<Result>;
  /** Write a whole database's rows in one transaction, all or nothing. */
  fill(write: Fill): void;
  rehearse(options: HubRecoveryOptions): Promise<RecoveryResult<Rehearsed>>;
  recover(options: HubRecoveryOptions): ReturnType<typeof recoverHubStorage>;
  snapshot(): Promise<ReturnType<typeof startupSnapshot>>;
  /** Throw unless its disk takes what the first writes of a start need, while
   * the room beside `others` stands too. This leaves nothing behind. */
  requireRoom(others: readonly string[]): Promise<void>;
}

const sqliteDatabase = (config: ListenerStorageConfig): HubDatabase => {
  const { databasePath, openWaitMs } = config;
  return {
    provision: async () => provision(config),
    needsUpgrade: async () => needsUpgrade(config),
    isProvisioned: async () => isProvisioned(databasePath, openWaitMs),
    isCopy: async () =>
      // A log that a replaced database left behind is not part of its
      // successor.
      existsSync(databasePath) &&
      inspectDatabase(databasePath, openWaitMs).foreignLog,
    verify: async () => verifyStored(config),
    isUnused: async () => isUnused(databasePath),
    lastFence: async () =>
      inspectDatabase(databasePath, openWaitMs).progress.fence,
    isLastRuns: async (recorded) =>
      sameDatabase(databasePath, recorded, openWaitMs),
    decider: async () => undefined,
    requireUndecided: async () => undefined,
    read: async (read) => readStored(config, read),
    fill(write) {
      const { sqlite } = connect(config);
      try {
        // Refused before the first row while anyone else reads the file, and
        // nobody can begin to. A reader could keep the log from moving into
        // the main file below, and it would then look like another database's.
        sqlite.run("PRAGMA locking_mode=EXCLUSIVE");
        sqlite.transaction(() => write(drizzle(sqlite), sql``)).immediate();
        sqlite.run("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        // The lock goes with the next read, and only then: a closed connection
        // keeps it while one of its statements is still in memory.
        sqlite.run("PRAGMA locking_mode=NORMAL");
        sqlite.query("SELECT 1 FROM sqlite_schema").get();
        sqlite.close();
      }
    },
    rehearse: (options) => rehearseRecovery(config, options),
    recover: (options) => recoverHubStorage(config, options),
    async snapshot() {
      const { sqlite } = connect(config);
      try {
        return startupSnapshot(sqlite);
      } finally {
        sqlite.close();
      }
    },
    requireRoom: async (others) => requireRoomFor([databasePath, ...others]),
  };
};

export const databaseOf = (config: ListenerStorageConfig): HubDatabase =>
  config.postgres
    ? postgresDatabase({ ...config, ...config.postgres })
    : sqliteDatabase(config);
