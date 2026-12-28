import { existsSync } from "node:fs";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
} from "../recovery-log/sqlite.ts";
import { databaseOf, type HubDatabase } from "../storage/database.ts";
import type { ProvisionConfig } from "./config.ts";
import { checked, checkedAsync, Refusal } from "./failure.ts";
import { openLogFile } from "./recovery-connection.ts";
import { explainingCutOff } from "./unfinished-start.ts";

async function ensureRecoveryFiles(
  database: HubDatabase,
  instanceId: string,
  recoveryLogPath: string,
  recoveryCopyPath: string | undefined,
) {
  if (!existsSync(recoveryLogPath)) {
    if (recoveryCopyPath !== undefined && existsSync(recoveryCopyPath))
      throw new Refusal(
        "log-missing",
        undefined,
        `${recoveryLogPath}: there is no recovery log, and its synchronous copy remains. Run: main.js rebuild-log <configuration>`,
      );
    // A new log would forget what this database has decided.
    if (!(await checkedAsync("storage-unavailable", database.isUnused)))
      throw Refusal.lostLog(recoveryLogPath);
    openLogFile(() => createSqliteRecoveryLog(recoveryLogPath, instanceId));
  }
  if (recoveryCopyPath !== undefined && !existsSync(recoveryCopyPath))
    openLogFile(() =>
      createSqliteRecoveryCopy(recoveryLogPath, recoveryCopyPath),
    );
}

/** Make what this Hub still misses: its database, and its recovery log when
 * that is a file. What exists is only checked. An administrator provisions a
 * log in PostgreSQL. */
export async function provisionHub(config: ProvisionConfig) {
  const { storage, recoveryLogPath, recoveryCopyPath } = config;
  // First the database, which refuses a wrong instance.
  const database = checked("storage-unavailable", () => databaseOf(storage));
  await explainingCutOff(config, () =>
    checkedAsync("storage-unavailable", database.provision),
  );
  if (recoveryLogPath === undefined) return;
  const { instance } = storage;
  await ensureRecoveryFiles(
    database,
    instance.instanceId,
    recoveryLogPath,
    recoveryCopyPath,
  );
  const options =
    recoveryCopyPath === undefined ? {} : { copyPath: recoveryCopyPath };
  using coordinator = openLogFile(() =>
    openSqliteRecoveryCoordinator(recoveryLogPath, options),
  );
  const known = await coordinator.readCoordinator(instance.instanceId);
  if (known.ok) return;
  if (known.code === "unknown-head") throw Refusal.foreignLog(recoveryLogPath);
  throw new Refusal("recovery-unavailable", known);
}
