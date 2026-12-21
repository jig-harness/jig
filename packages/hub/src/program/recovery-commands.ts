import { isAbsolute } from "node:path";
import { existsSync } from "node:fs";
import { createSystemClock } from "../adapters/system-clock.ts";
import type { LogInput } from "../core/log-record.ts";
import {
  type SourceSubject,
  subjectKey,
} from "../core/source-bindings/subjects.ts";
import { writeBackup } from "../storage/backup.ts";
import { readStored } from "../storage/connection.ts";
import { inspectDatabase } from "../storage/origin.ts";
import { sourceBindingReads } from "../storage/source-bindings.ts";
import { measurePackage } from "./artifacts.ts";
import { type Config, readConfig } from "./config.ts";
import { checked, diagnostic, primary, Refusal } from "./failure.ts";
import { connectRecovery, connectRehearsal } from "./recovery.ts";
import { verifyBindings } from "./restore-bindings.ts";
import { unconfirmedOwners } from "./source-binding-commands.ts";
import { configuredSubjects } from "./sources-config.ts";

// Only closed codes, scrubbed causes and names from the operator's own
// configuration reach this log, so a command prints them as they are.
const logger = {
  log: ({ event, fields }: LogInput) =>
    console.error(JSON.stringify({ event, ...fields })),
};

/** Write a backup that `restore` can open, as a rehearsal proves first. */
async function backup(config: Config, target: string | undefined) {
  if (!target || !isAbsolute(target))
    throw new Refusal(
      "invalid-configuration",
      undefined,
      "give the backup an absolute path",
    );
  if (existsSync(target)) throw new Refusal("backup-exists");
  try {
    await writeBackup(config.storage, target, (copy) =>
      connectRehearsal(config.recovery, copy, logger),
    );
  } catch (error) {
    if (primary(error) instanceof Refusal) throw error;
    throw new Refusal("storage-unavailable", error);
  }
}

/** Which configured sources have their bindings in the backup itself. */
function keptInBackup(
  storage: Config["storage"],
  sources: NonNullable<Config["sources"]>,
) {
  const files = inspectDatabase(storage.databasePath);
  const kept = readStored(
    storage,
    (db) => {
      const { storedSource } = sourceBindingReads(db);
      return new Set(
        configuredSubjects(sources)
          .filter((subject) => storedSource(subject, 0))
          .map(subjectKey),
      );
    },
    files.foreignLog ? files : undefined,
  );
  return (subject: SourceSubject) => kept.has(subjectKey(subject));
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
  if (!existsSync(storage.databasePath))
    throw new Refusal("unprovisioned-database");
  const clock = createSystemClock();
  let refusedSources: readonly string[] = [];
  await using restored = await connectRecovery(
    config.recovery,
    storage,
    clock,
    logger,
    "restore",
    async () => {
      if (!sources) return;
      refusedSources = await verifyBindings({
        config: sources,
        instanceId: storage.instance.instanceId,
        clock,
        fetch: (url, init) => fetch(url, init),
        log: logger.log,
        inBackup: checked("storage-unavailable", () =>
          keptInBackup(storage, sources),
        ),
      });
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

type RecoveryCommand = "backup" | "restore";

export function isRecoveryCommand(
  name: string | undefined,
): name is RecoveryCommand {
  return name === "backup" || name === "restore";
}

export async function runRecoveryCommand(
  command: RecoveryCommand,
  args: readonly string[],
) {
  try {
    const [file, target] = args;
    if (!file || args.length !== (command === "backup" ? 2 : 1))
      throw new Refusal(
        "invalid-configuration",
        undefined,
        "expected backup <configuration> <file> or restore <configuration>",
      );
    const config = checked("invalid-configuration", () =>
      readConfig(file, "start"),
    );
    if (command === "backup") await backup(config, target);
    else await restore(config);
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
  }
}
