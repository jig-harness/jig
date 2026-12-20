import { isAbsolute } from "node:path";
import { existsSync } from "node:fs";
import { createSystemClock } from "../adapters/system-clock.ts";
import { admitCopy, StaleDatabaseLog, writeBackup } from "../storage/backup.ts";
import { measurePackage } from "./artifacts.ts";
import { type Config, readConfig } from "./config.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";
import { connectRecovery } from "./recovery.ts";

function backup(storage: Config["storage"], target: string | undefined) {
  if (!target || !isAbsolute(target))
    throw new Refusal(
      "invalid-configuration",
      undefined,
      "give the backup an absolute path",
    );
  if (existsSync(target)) throw new Refusal("backup-exists");
  checked("storage-unavailable", () => writeBackup(storage, target));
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
  checked("storage-unavailable", () => {
    try {
      admitCopy(storage);
    } catch (error) {
      if (!(error instanceof StaleDatabaseLog)) throw error;
      throw new Refusal(
        "stale-database-log",
        error,
        "the -wal file belongs to an earlier database. Delete the database with its -wal and -shm files. Then put the backup in place again, or provision a new database, and repeat the restore",
      );
    }
  });
  await using restored = await connectRecovery(
    config.recoveryUrl,
    config.readOperatorUrl,
    storage,
    createSystemClock(),
    (kind) => console.error(JSON.stringify({ event: "hub.recovery", kind })),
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
    // A backup only reads the database, so it reads no secret.
    if (command === "backup")
      backup(
        checked("invalid-configuration", () => readConfig(file, "provision"))
          .storage,
        target,
      );
    else
      await restore(
        checked("invalid-configuration", () => readConfig(file, "start")),
      );
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
  }
}
