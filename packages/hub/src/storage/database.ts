// Scope: the database of one Hub, whichever engine keeps it, for the program
// that provisions, checks, rehearses and recovers it.
import { existsSync } from "node:fs";
import type { RecordedRun, RecoveryResult } from "../recovery-log/port.ts";
import {
  connect,
  type ListenerStorageConfig,
  type Queries,
  readStored,
  verifyStored,
} from "./connection.ts";
import { inspectDatabase, sameDatabase } from "./origin.ts";
import { postgresDatabase } from "./postgres/database.ts";
import {
  isProvisioned,
  isUnused,
  provision,
  startupSnapshot,
} from "./program.ts";
import type { HubRecoveryOptions } from "./recover.ts";
import { recoverHubStorage } from "./recovered.ts";
import { rehearseRecovery } from "./rehearsal.ts";

export interface HubDatabase {
  /** Make it, finish it or upgrade it. A foreign one is refused. */
  provision(): Promise<void>;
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
  read<Result>(read: (db: Queries) => Result): Promise<Result>;
  rehearse(options: HubRecoveryOptions): Promise<RecoveryResult<void>>;
  recover(options: HubRecoveryOptions): ReturnType<typeof recoverHubStorage>;
  snapshot(): Promise<ReturnType<typeof startupSnapshot>>;
}

const sqliteDatabase = (config: ListenerStorageConfig): HubDatabase => {
  const { databasePath } = config;
  return {
    provision: async () => provision(config),
    isProvisioned: async () => isProvisioned(databasePath),
    isCopy: async () =>
      // A log that a replaced database left behind is not part of its
      // successor.
      existsSync(databasePath) && inspectDatabase(databasePath).foreignLog,
    verify: async () => verifyStored(config),
    isUnused: async () => isUnused(databasePath),
    lastFence: async () => inspectDatabase(databasePath).progress.fence,
    isLastRuns: async (recorded) => sameDatabase(databasePath, recorded),
    read: async (read) => readStored(config, read),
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
  };
};

export const databaseOf = (config: ListenerStorageConfig): HubDatabase =>
  config.postgres
    ? postgresDatabase({ ...config, ...config.postgres })
    : sqliteDatabase(config);
