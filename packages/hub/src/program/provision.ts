import { existsSync } from "node:fs";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
} from "../recovery-log/sqlite.ts";
import { isUnused, provision } from "../storage/program.ts";
import type { ProvisionConfig } from "./config.ts";
import { checked, Refusal } from "./failure.ts";
import { openLogFile } from "./recovery-connection.ts";

function ensureRecoveryFiles(
  databasePath: string,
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
    if (!checked("storage-unavailable", () => isUnused(databasePath)))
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
export async function provisionHub({
  storage,
  recoveryLogPath,
  recoveryCopyPath,
}: ProvisionConfig) {
  // First the database, which refuses a wrong instance.
  checked("storage-unavailable", () => provision(storage));
  if (recoveryLogPath === undefined) return;
  const { databasePath, instance } = storage;
  ensureRecoveryFiles(
    databasePath,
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
