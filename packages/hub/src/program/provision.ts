import { randomInt } from "node:crypto";
import { statSync } from "node:fs";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  RecoveryLogFault,
  whileLogIsFree,
} from "../recovery-log/sqlite.ts";
import { faultOf } from "../recovery-log/sqlite-place.ts";
import { databaseOf, type HubDatabase } from "../storage/database.ts";
import { DatabaseServing } from "../storage/program.ts";
import { hasLivingHub } from "./administration-channel.ts";
import type { ProvisionConfig } from "./config.ts";
import { checked, checkedAsync, Refusal } from "./failure.ts";
import { openLogFile } from "./recovery-connection.ts";
import { explainingCutOff } from "./unfinished-start.ts";

/** A recovery log in a file, and its synchronous copy if there is one. */
interface LogFiles {
  readonly instanceId: string;
  readonly logPath: string;
  readonly copyPath: string | undefined;
}

/** Unlike `existsSync`, this refuses a path that it may not look at. */
function isThere(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    throw Refusal.log(faultOf(error, path));
  }
}

const hasCopy = ({ copyPath }: LogFiles) =>
  copyPath !== undefined && isThere(copyPath);

/** Refuse when the log is gone although something still tells of it. */
async function requireNeverHadLog(database: HubDatabase, files: LogFiles) {
  if (hasCopy(files))
    throw new Refusal(
      "log-missing",
      undefined,
      `${files.logPath}: there is no recovery log, and its synchronous copy remains. Run: main.js rebuild-log <configuration>`,
    );
  // A new log would forget what this database has decided.
  if (!(await checkedAsync("storage-unavailable", database.isUnused)))
    throw Refusal.lostLog(files.logPath);
}

/** Refuse a log that is damaged, busy or another Hub's. This brings a copy that
 * lags up to date, unless `leaveCopy` says that a Hub may still live: it would
 * take that for a change by another program, and pause. */
async function requireOwnLog(files: LogFiles, leaveCopy = false) {
  const { instanceId, logPath, copyPath } = files;
  const options =
    copyPath !== undefined && hasCopy(files) ? { copyPath, leaveCopy } : {};
  using coordinator = openLogFile(() =>
    openSqliteRecoveryCoordinator(logPath, options),
  );
  const known = await coordinator.readCoordinator(instanceId);
  if (known.ok) return;
  if (known.code === "unknown-head") throw Refusal.foreignLog(logPath);
  throw new Refusal("recovery-unavailable", known);
}

async function ensureRecoveryFiles(database: HubDatabase, files: LogFiles) {
  const { instanceId, logPath, copyPath } = files;
  if (!isThere(logPath)) {
    await requireNeverHadLog(database, files);
    openLogFile(() => createSqliteRecoveryLog(logPath, instanceId));
  }
  if (copyPath !== undefined && !isThere(copyPath))
    openLogFile(() => createSqliteRecoveryCopy(logPath, copyPath));
}

/** How long an upgrade waits for another command that holds the log, such as
 * a second `provision`. A Hub that starts holds it for longer. */
const LOG_TURN_MS = 5_000;

/** Change the database only when the log lets it: what the log refuses comes
 * before the change, and no Hub can open the log until the change is made. */
async function changeDatabase(
  database: HubDatabase,
  files: LogFiles,
  change: () => Promise<void>,
) {
  if (!isThere(files.logPath)) {
    await requireNeverHadLog(database, files);
    return await change();
  }
  await requireOwnLog(files, true);
  try {
    await whileLogIsFree(files.logPath, change);
  } catch (error) {
    throw error instanceof RecoveryLogFault ? Refusal.log(error) : error;
  }
}

/** What an upgrade cannot rule out when the database is on a server. */
const UPGRADED =
  "The database now has the schema of this release, and a Hub of an earlier release cannot start on it. This command sees a Hub on another machine only while that Hub holds the session for its decisions. For about a minute after the database server restarted or a standby took over, a Hub can be without it. If one still runs on another machine, stop it and start this release instead.";

/** Bring an existing database to this release, unless a Hub of this machine
 * lives. A Hub can be without any session on its database server for a minute,
 * after that restarted for example, so its server alone cannot tell. */
async function upgrade(
  { storage }: ProvisionConfig,
  database: HubDatabase,
  files: LogFiles | undefined,
) {
  const change = () => checkedAsync("storage-unavailable", database.provision);
  const needsUpgrade = () =>
    checkedAsync("storage-unavailable", database.needsUpgrade);
  await checkedAsync("storage-unavailable", async () => {
    if (await hasLivingHub(storage.databasePath))
      throw new DatabaseServing(storage.postgres ? "postgres" : "sqlite");
  });
  if (!files) return await change();
  const end = performance.now() + LOG_TURN_MS;
  for (;;) {
    try {
      return await changeDatabase(database, files, change);
    } catch (error) {
      const isBusy = error instanceof Refusal && error.code === "log-busy";
      if (!isBusy || performance.now() > end) throw error;
    }
    await Bun.sleep(randomInt(50, 150));
    // Another `provision` was faster.
    if (!(await needsUpgrade())) return await change();
  }
}

/** Make what this Hub still misses: its database, and its recovery log when
 * that is a file. What exists is only checked, or upgraded while no Hub lives.
 * An administrator provisions a log in PostgreSQL. */
export async function provisionHub(config: ProvisionConfig) {
  const { storage, recoveryLogPath: logPath, recoveryCopyPath } = config;
  const { instanceId } = storage.instance;
  const files =
    logPath === undefined
      ? undefined
      : { instanceId, logPath, copyPath: recoveryCopyPath };
  // First the database, which refuses a wrong instance.
  const database = checked("storage-unavailable", () => databaseOf(storage));
  await explainingCutOff(config, async () => {
    const needed = await checkedAsync(
      "storage-unavailable",
      database.needsUpgrade,
    );
    if (needed) {
      await upgrade(config, database, files);
      if (storage.postgres) console.error(UPGRADED);
    } else await checkedAsync("storage-unavailable", database.provision);
  });
  if (!files) return;
  await ensureRecoveryFiles(database, files);
  await requireOwnLog(files);
}
