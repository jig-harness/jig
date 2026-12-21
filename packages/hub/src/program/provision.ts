import { existsSync } from "node:fs";
import {
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
} from "../recovery-log/sqlite.ts";
import { isUnused, provision } from "../storage/program.ts";
import type { ProvisionConfig } from "./config.ts";
import { checked, Refusal } from "./failure.ts";
import { openLogFile } from "./recovery-connection.ts";

/** Make what this Hub still misses: its database, and its recovery log when
 * that is a file. What exists is only checked. An administrator provisions a
 * log in PostgreSQL. */
export async function provisionHub({
  storage,
  recoveryLogPath,
}: ProvisionConfig) {
  // First the database, which refuses a wrong instance.
  checked("storage-unavailable", () => provision(storage));
  if (recoveryLogPath === undefined) return;
  const { databasePath, instance } = storage;
  if (!existsSync(recoveryLogPath)) {
    // A new log would forget what this database has decided.
    if (!checked("storage-unavailable", () => isUnused(databasePath)))
      throw Refusal.lostLog(recoveryLogPath);
    openLogFile(() =>
      createSqliteRecoveryLog(recoveryLogPath, instance.instanceId),
    );
  }
  using coordinator = openLogFile(() =>
    openSqliteRecoveryCoordinator(recoveryLogPath),
  );
  const known = await coordinator.readCoordinator(instance.instanceId);
  if (known.ok) return;
  if (known.code === "unknown-head") throw Refusal.foreignLog(recoveryLogPath);
  throw new Refusal("recovery-unavailable", known);
}
