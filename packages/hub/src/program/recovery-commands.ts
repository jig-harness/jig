import { isAbsolute } from "node:path";
import { existsSync } from "node:fs";
import { createSystemClock } from "../adapters/system-clock.ts";
import type { LogInput } from "../core/log-record.ts";
import { writeBackup } from "../storage/backup.ts";
import { measurePackage } from "./artifacts.ts";
import { type Config, readConfig } from "./config.ts";
import { checked, diagnostic, primary, Refusal } from "./failure.ts";
import { connectRecovery, connectRehearsal } from "./recovery.ts";

// Only closed codes reach this log, so a command prints them as they are.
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
      connectRehearsal(
        config.recoveryUrl,
        config.readOperatorUrl,
        copy,
        logger,
      ),
    );
  } catch (error) {
    if (primary(error) instanceof Refusal) throw error;
    throw new Refusal("storage-unavailable", error);
  }
}

/** Open the copy at the database path as a backup. The new epoch and its
 * quarantine are committed before this returns, and it opens no listener. */
async function restore(config: Config) {
  const { storage } = config;
  if (
    checked("package-incompatible", measurePackage) !==
    config.expectedPackageDigest
  )
    throw new Refusal("package-incompatible");
  if (!existsSync(storage.databasePath))
    throw new Refusal("unprovisioned-database");
  await using restored = await connectRecovery(
    config.recoveryUrl,
    config.readOperatorUrl,
    storage,
    createSystemClock(),
    logger,
    "restore",
  );
  const { recoveryEpoch, quarantineEndsAtMs } = restored.recovery;
  console.log(
    JSON.stringify({ restored: { recoveryEpoch, quarantineEndsAtMs } }),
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
