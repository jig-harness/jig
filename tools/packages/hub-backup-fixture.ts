// Scope: restoring a backup file in the tests that take backups of a busy Hub.
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { recoverAuthority } from "../../packages/hub/src/program/recovery.ts";
import type { hubFiles } from "./hub-restore-fixture.ts";
import { openLocalRecoveryAnchor } from "./recovery-log/local-anchor.ts";

/** The local recovery log in a program's configuration. */
export const logAt = (recoveryLogPath: string) => ({
  recoveryLogPath,
  recoveryUrlFile: undefined,
  recoveryOperatorUrlFile: undefined,
});

/** Restore a backup file against the installation's recovery log. */
export async function restoreCopy(
  backupPath: string,
  anchorPath: string,
  storage: ReturnType<typeof hubFiles>["storage"],
) {
  const trial = mkdtempSync(join(tmpdir(), "jig-hub-backup-check-"));
  try {
    const dbPath = join(trial, "hub.sqlite");
    copyFileSync(backupPath, dbPath);
    using port = openLocalRecoveryAnchor(anchorPath, {
      partitions: ["directory", "work"],
    });
    const recovered = await recoverAuthority(
      { log: port, coordinator: port },
      { ...storage, databasePath: dbPath },
      createSystemClock(),
      "restore",
    );
    await recovered.authority.stop();
    return recovered.recovery.recoveryEpoch;
  } finally {
    rmSync(trial, { recursive: true, force: true });
  }
}
