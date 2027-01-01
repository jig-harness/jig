import { dirname, isAbsolute } from "node:path";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { createSystemClock } from "../adapters/system-clock.ts";
import type { LogInput } from "../core/log-record.ts";
import { subjectKey } from "../core/source-bindings/subjects.ts";
import { writeBackup } from "../storage/backup.ts";
import { type CopyPace, ShortDisk } from "../storage/copy.ts";
import { databaseOf } from "../storage/database.ts";
import {
  contention,
  DamagedDatabase,
  type Queries,
} from "../storage/connection.ts";
import { sourceBindingReads } from "../storage/source-bindings.ts";
import { measurePackage } from "./artifacts.ts";
import { type Config, type ProvisionConfig, readConfig } from "./config.ts";
import {
  checked,
  checkedAsync,
  diagnostic,
  primary,
  Refusal,
} from "./failure.ts";
import { connectRecovery, connectRehearsal } from "./recovery.ts";
import {
  rebuildSqliteRecoveryLog,
  RecoveryLogFault,
} from "../recovery-log/sqlite.ts";
import { rehearse } from "./rehearse-restore.ts";
import { verifyBindings } from "./restore-bindings.ts";
import { unconfirmedOwners } from "./source-binding-commands.ts";
import { configuredSubjects, mergeRepositories } from "./sources-config.ts";
import { pushTransitionKeysFor } from "../push/delivery.ts";

// Only closed codes, scrubbed causes and names from the operator's own
// configuration reach this log, so a command prints them as they are.
const logger = {
  log: ({ event, fields }: LogInput) =>
    console.error(JSON.stringify({ event, ...fields })),
};

const BACKUP_TRIES = 4;
const BACKUP_RETRY_MS = 200;

function isBackupContention(error: unknown): boolean {
  const failure = primary(error);
  if (failure instanceof Refusal)
    return failure.code === "hub-busy" || failure.code === "log-busy";
  return contention(failure) !== undefined;
}

/** What a backup that failed tells the operator. */
export function mapBackupFailure(
  error: unknown,
  databasePath: string,
  target: string,
): Refusal {
  if (isBackupContention(error)) return Refusal.busy(error);
  const failure = primary(error);
  // The rehearsal copies too, and its refusal then has the reason as its cause.
  const inner = failure instanceof Refusal ? failure.cause : failure;
  if (inner instanceof ShortDisk)
    return Refusal.shortDisk(dirname(target), inner);
  if (failure instanceof DamagedDatabase)
    return Refusal.damaged(databasePath, failure);
  return failure instanceof Refusal
    ? failure
    : new Refusal("storage-unavailable", error);
}

async function tryWriteBackup(
  config: Config,
  target: string,
  copyPace: CopyPace,
): Promise<Refusal | undefined> {
  try {
    await writeBackup({ ...config.storage, copyPace }, target, (copy) =>
      connectRehearsal(config.recovery, copy, logger),
    );
    return undefined;
  } catch (error) {
    const failure = mapBackupFailure(
      error,
      config.storage.databasePath,
      target,
    );
    if (failure.code !== "hub-busy") throw failure;
    return failure;
  }
}

async function writeBackupRetrying(config: Config, target: string) {
  const copyPace = { bytesPerSecond: config.backupBytesPerSecond };
  for (let attempt = 1; attempt <= BACKUP_TRIES; attempt++) {
    const busy = await tryWriteBackup(config, target, copyPace);
    if (!busy) return;
    if (attempt === BACKUP_TRIES) throw busy;
    await sleep(BACKUP_RETRY_MS * attempt);
  }
}

/** Write a backup that `restore` can open, as a rehearsal proves first. */
async function backup(config: Config, target: string | undefined) {
  if (!target || !isAbsolute(target))
    throw new Refusal(
      "invalid-configuration",
      undefined,
      "give the backup an absolute path",
    );
  if (config.storage.postgres)
    throw new Refusal(
      "invalid-configuration",
      undefined,
      "this command copies a database in a file. Back up this one with PostgreSQL's own tools, as the README's section \"The database in PostgreSQL\" says",
    );
  if (existsSync(target)) throw new Refusal("backup-exists");
  await writeBackupRetrying(config, target);
}

/** Which configured sources the restored store will answer for itself. */
function keptAfter(sources: NonNullable<Config["sources"]>, db: Queries) {
  const { storedSource } = sourceBindingReads(db);
  return new Set(
    configuredSubjects(sources)
      .filter((subject) => storedSource(subject, 0))
      .map(subjectKey),
  );
}

/** Open the copy at the database path as a backup. Every source binding is
 * verified first. The new epoch, authority generation and quarantine are
 * committed before this returns, and it opens no listener. */
async function restore(config: Config) {
  const { storage, sources } = config;
  if (
    checked("package-incompatible", measurePackage) !==
    config.expectedPackageDigest
  )
    throw new Refusal("package-incompatible");
  if (
    storage.postgres
      ? !(await checkedAsync(
          "storage-unavailable",
          databaseOf(storage).isProvisioned,
        ))
      : !existsSync(storage.databasePath)
  )
    throw new Refusal("unprovisioned-database");
  const clock = createSystemClock();
  const pushTransitionKeys = config.vapidKey
    ? pushTransitionKeysFor(mergeRepositories(sources))
    : undefined;
  let refusedSources: readonly string[] = [];
  let kept: ReadonlySet<string> = new Set();
  await using restored = await connectRecovery(
    config.recovery,
    storage,
    clock,
    logger,
    "restore",
    {
      ...(pushTransitionKeys ? { pushTransitionKeys } : {}),
      // The log can hold an owner's first binding that the backup lacks.
      onRehearsed(db) {
        if (sources) kept = keptAfter(sources, db);
      },
      async beforeFence() {
        if (!sources) return;
        refusedSources = await verifyBindings({
          config: sources,
          instanceId: storage.instance.instanceId,
          clock,
          fetch: (url, init) => fetch(url, init),
          log: logger.log,
          keptHere: (subject) => kept.has(subjectKey(subject)),
        });
      },
    },
  );
  const { recoveryEpoch, quarantineEndsAtMs } = restored.recovery;
  const { authorityGeneration } = restored;
  console.log(
    JSON.stringify({
      restored: {
        recoveryEpoch,
        authorityGeneration,
        quarantineEndsAtMs,
        refusedSources,
        unconfirmedOwners: sources
          ? unconfirmedOwners(sources, restored.authority)
          : [],
      },
    }),
  );
}

/** Rebuild a lost log from its synchronous copy under a new recovery epoch. */
async function rebuildLog(config: ProvisionConfig) {
  const { recoveryLogPath, recoveryCopyPath } = config;
  if (recoveryLogPath === undefined || recoveryCopyPath === undefined)
    throw new Refusal(
      "invalid-configuration",
      undefined,
      "rebuild-log needs recoveryLogPath and recoveryCopyPath",
    );
  let rebuilt: Awaited<ReturnType<typeof rebuildSqliteRecoveryLog>>;
  try {
    rebuilt = await rebuildSqliteRecoveryLog(
      recoveryLogPath,
      recoveryCopyPath,
      config.storage.instance.instanceId,
    );
  } catch (error) {
    if (error instanceof RecoveryLogFault) throw Refusal.rebuild(error);
    throw error;
  }
  if (!rebuilt.ok) throw new Refusal("recovery-unavailable", rebuilt);
  console.log(
    JSON.stringify({
      rebuilt: {
        coordinatorFenceToken: rebuilt.value.coordinatorFenceToken,
        recoveryEpoch: rebuilt.value.recoveryEpoch,
      },
    }),
  );
}

const COMMANDS = [
  "backup",
  "restore",
  "rebuild-log",
  "rehearse-restore",
] as const;
type RecoveryCommand = (typeof COMMANDS)[number];

const ARGUMENTS: Partial<Record<RecoveryCommand, number>> = {
  backup: 2,
  "rehearse-restore": 3,
};

export function isRecoveryCommand(
  name: string | undefined,
): name is RecoveryCommand {
  return COMMANDS.some((command) => command === name);
}

async function executeRecoveryCommand(
  command: RecoveryCommand,
  file: string,
  target: string | undefined,
  log: string | undefined,
) {
  if (command === "rehearse-restore") {
    await rehearse(
      checked("invalid-configuration", () => readConfig(file, "provision")),
      target,
      log,
    );
    return;
  }
  if (command === "rebuild-log") {
    await rebuildLog(
      checked("invalid-configuration", () => readConfig(file, "provision")),
    );
    return;
  }
  const config = checked("invalid-configuration", () =>
    readConfig(file, "start"),
  );
  if (command === "backup") await backup(config, target);
  else await restore(config);
}

export async function runRecoveryCommand(
  command: RecoveryCommand,
  args: readonly string[],
) {
  try {
    const [file, target, log] = args;
    if (!file || args.length !== (ARGUMENTS[command] ?? 1))
      throw new Refusal(
        "invalid-configuration",
        undefined,
        "expected backup <configuration> <file>, restore <configuration>, rebuild-log <configuration> or rehearse-restore <configuration> <database> <recovery log>",
      );
    await executeRecoveryCommand(command, file, target, log);
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
  }
}
