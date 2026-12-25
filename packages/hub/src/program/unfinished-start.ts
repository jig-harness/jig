// Scope: a first start that a kill or a power failure cut off, told apart from
// a store that a Hub has served from.
import { existsSync } from "node:fs";
import { openSqliteRecoveryCoordinator } from "../recovery-log/sqlite.ts";
import { isCutOffUnused } from "../storage/origin.ts";
import type { ProvisionConfig } from "./config.ts";
import { Refusal } from "./failure.ts";

type Store = Pick<
  ProvisionConfig,
  "storage" | "recoveryLogPath" | "recoveryCopyPath"
>;

/** Whether a log in a file, if there is one, says that no Hub ever served. A
 * run enters the log before it decides anything. */
async function isUnusedLog({
  storage,
  recoveryLogPath,
  recoveryCopyPath,
}: Store): Promise<boolean> {
  // A log on a server outlives these files. Should it hold a run, the next
  // start after the step asks for a restore, which repeats every decision.
  if (recoveryLogPath === undefined) return true;
  if (!existsSync(recoveryLogPath))
    return recoveryCopyPath === undefined || !existsSync(recoveryCopyPath);
  using coordinator = openSqliteRecoveryCoordinator(recoveryLogPath);
  const run = await coordinator.readRun(storage.instance.instanceId);
  return run.ok && run.value === undefined;
}

async function neverServed(store: Store): Promise<boolean> {
  const { databasePath, postgres } = store.storage;
  return (
    !postgres && isCutOffUnused(databasePath) && (await isUnusedLog(store))
  );
}

/** Run a step of a start or of provisioning. When it fails because the first
 * start was cut off, say so, and name the files and the safe step. */
export async function explainingCutOff<T>(
  store: Store,
  step: () => Promise<T>,
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    const [unused] = await Promise.allSettled([neverServed(store)]);
    // In doubt, also when the log cannot be read, the refusal stays as it is.
    if (unused.status === "rejected" || !unused.value) throw error;
    throw Refusal.unfinishedStart(store.storage.databasePath, error);
  }
}
