// Scope: a first start that a kill or a power failure cut off, told apart from
// a store that a Hub has served from.
import { statSync } from "node:fs";
import { openSqliteRecoveryCoordinator } from "../recovery-log/sqlite.ts";
import { isCutOffUnused } from "../storage/origin.ts";
import type { ProvisionConfig } from "./config.ts";
import { Refusal } from "./failure.ts";

type Store = Pick<
  ProvisionConfig,
  "storage" | "recoveryLogPath" | "recoveryCopyPath"
>;

/** Unlike `existsSync`, this throws for a path that it may not look at. */
const isAbsent = (path: string) =>
  statSync(path, { throwIfNoEntry: false }) === undefined;

/** Whether a log or its copy is gone, and nothing beside it says it was there. */
const neverWas = (path: string) =>
  ["", "-wal", "-note"].every((suffix) => isAbsent(path + suffix));

/** Whether a log in a file, if there is one, says that no Hub ever served. A
 * run enters the log, and its synchronous copy, before it decides anything. */
async function isUnusedLog({
  storage,
  recoveryLogPath,
  recoveryCopyPath,
}: Store): Promise<boolean> {
  // A log on a server outlives these files. Should it hold a run, the next
  // start after the step asks for a restore, which repeats every decision.
  if (recoveryLogPath === undefined) return true;
  const noCopy = recoveryCopyPath === undefined || neverWas(recoveryCopyPath);
  if (isAbsent(recoveryLogPath)) return noCopy && neverWas(recoveryLogPath);
  // Opened together, a log that is behind its copy is refused, and so is a copy
  // that is another log's or has lost its main file.
  using coordinator = openSqliteRecoveryCoordinator(
    recoveryLogPath,
    noCopy ? {} : { copyPath: recoveryCopyPath },
  );
  const run = await coordinator.readRun(storage.instance.instanceId);
  return run.ok && run.value === undefined;
}

/** When no Hub ever served, as far as the files tell: the log and the copy that
 * are configured and absent. Provisioning makes them last, but their disk may
 * also not be mounted, so the refusal names them. */
async function neverServed(store: Store): Promise<string[] | undefined> {
  const { databasePath, postgres } = store.storage;
  if (postgres || !isCutOffUnused(databasePath) || !(await isUnusedLog(store)))
    return undefined;
  return [store.recoveryLogPath, store.recoveryCopyPath].filter(
    (path) => path !== undefined && isAbsent(path),
  ) as string[];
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
    const [absent] = await Promise.allSettled([neverServed(store)]);
    // In doubt, also when the log cannot be read, the refusal stays as it is.
    if (absent.status === "rejected" || !absent.value) throw error;
    const { databasePath } = store.storage;
    throw Refusal.unfinishedStart(databasePath, absent.value, error);
  }
}
