// Scope: finding out whether a recovery would succeed, before it fences the log.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { success } from "../recovery-log/integrity.ts";
import type { RecoveryResult } from "../recovery-log/port.ts";
import {
  connect,
  type ListenerStorageConfig,
  type Queries,
  readStored,
} from "./connection.ts";
import { copyDatabase, copyPaced, ShortDisk } from "./copy.ts";
import { admitAlone, inspectDatabase } from "./origin.ts";
import {
  applyReplay,
  currentGeneration,
  diagnose,
  fences,
  holdsReason,
  type HubRecoveryOptions,
  localPositions,
  readReplay,
  RecoveryPlace,
  RecoveryStopped,
  stopped,
  verifyGeneration,
} from "./recover.ts";
import type { RecoveryStore } from "./recovery-store.ts";
import { recoveryRows } from "./row-changes.ts";

/** What a rehearsal that succeeded has tried. */
export interface Rehearsed {
  /** The decisions of the log that the database misses. */
  readonly replayed: number;
}

/** The database that a rehearsal leaves as it is. */
export interface RehearsedStore {
  read<Result>(read: (db: Queries) => Result): Result;
  /** Run `replay` where nothing that it writes stays. Only writing proves that
   * the rows of this database are the ones that the log expects. */
  trial(
    replay: (
      store: Pick<RecoveryStore, "db" | "apply" | "writes">,
    ) => Promise<void>,
  ): Promise<void>;
}

export type OpenRehearsedStore = (
  reason: HubRecoveryOptions["reason"],
) => RehearsedStore | Promise<RehearsedStore>;

/** Tries a replay on a copy of the file, which is then deleted. */
const rehearsedSqlite =
  (config: ListenerStorageConfig): OpenRehearsedStore =>
  (reason) => {
    const files = inspectDatabase(config.databasePath, config.openWaitMs);
    const { foreignLog, backup } = files;
    if (reason === "reconcile" && foreignLog)
      throw new RecoveryStopped("restore-required");
    return {
      read: (read) => readStored(config, read, foreignLog ? files : undefined),
      async trial(replay) {
        const directory = mkdtempSync(`${config.databasePath}-rehearsal-`);
        const databasePath = join(directory, "hub.sqlite");
        try {
          const { copyPace, openWaitMs } = config;
          if (copyPace && !foreignLog)
            await copyPaced(
              config.databasePath,
              databasePath,
              copyPace,
              openWaitMs,
            );
          else
            copyDatabase(
              config.databasePath,
              databasePath,
              foreignLog,
              openWaitMs,
            );
          admitAlone(databasePath, backup);
          const { sqlite, db } = connect({ ...config, databasePath });
          try {
            sqlite.run("BEGIN IMMEDIATE");
            await replay({ db, ...recoveryRows(sqlite) });
          } finally {
            sqlite.close();
          }
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      },
    };
  };

/** Find out whether a recovery would succeed. It changes neither the database
 * nor the log, so a refusal disturbs no Hub that is serving. */
export async function rehearseStore(
  config: Pick<ListenerStorageConfig, "instance">,
  options: HubRecoveryOptions,
  open: OpenRehearsedStore,
): Promise<RecoveryResult<Rehearsed>> {
  const place = new RecoveryPlace();
  try {
    const { previous, next } = fences(config, options);
    const store = await open(options.reason);
    const local = store.read((db) => ({
      ...localPositions(db),
      outdated: holdsReason(db),
    }));
    if (local.outdated) throw new RecoveryStopped("invalid-input");
    const replay = await readReplay(options, next, local, place, previous);
    const current = await currentGeneration(config, options);
    verifyGeneration(local, current, options.reason);
    const { onRehearsed } = options;
    if (replay.adopted.length + replay.entries.length)
      await store.trial(async (trial) => {
        await applyReplay(
          trial,
          replay,
          next,
          place,
          options.pushTransitionKeys,
          options.now?.(),
        );
        onRehearsed?.(trial.db);
      });
    else if (onRehearsed) store.read(onRehearsed);
    return success({ replayed: replay.entries.length });
  } catch (error) {
    // It says nothing about the database or the log.
    if (error instanceof ShortDisk) throw error;
    diagnose(options.onFailure, error, place.of(error));
    return stopped(error);
  }
}

/** The same for a Hub's SQLite file. */
export const rehearseRecovery = (
  config: ListenerStorageConfig,
  options: HubRecoveryOptions,
) => rehearseStore(config, options, rehearsedSqlite(config));
