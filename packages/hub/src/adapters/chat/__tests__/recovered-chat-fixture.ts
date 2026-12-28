// Scope: lightweight recovered Hub storage fixture for chat bridge and store
// tests, backed by a real SQLite Hub database and independent SQLite recovery
// log in a scoped temporary directory.
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostedRecoveryLog } from "../../../recovery-log/port.ts";
import {
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
} from "../../../recovery-log/sqlite.ts";
import {
  recoverHubStorage,
  type RecoveredHubStorage,
} from "../../../storage/index.ts";
import { migrateHub } from "../../../storage/schema.ts";

export interface RecoveredChatFixture {
  readonly dir: string;
  readonly databasePath: string;
  readonly db: Database;
  readonly storage: RecoveredHubStorage;
  reopen(
    reason?: "reconcile" | "restore",
    databasePath?: string,
  ): Promise<RecoveredHubStorage>;
  close(): void;
}

export async function openRecoveredChatFixture(
  instanceId: string,
  /** Lets a test interpose on the independent log the storage writes to. */
  wrapLog: (log: HostedRecoveryLog) => HostedRecoveryLog = (log) => log,
): Promise<RecoveredChatFixture> {
  const dir = mkdtempSync(join(tmpdir(), "jig-chat-recovery-"));
  const databasePath = join(dir, "hub.sqlite");
  const logPath = join(dir, "anchor.sqlite");
  const db = new Database(databasePath);
  migrateHub(db);
  db.run("INSERT INTO instance_root VALUES (1, ?, 1, 'manifest-digest', 0)", [
    instanceId,
  ]);
  db.run(
    "INSERT INTO partition_head VALUES ('directory', 'directory', 0, NULL, NULL), ('work', 'work', 0, NULL, NULL)",
  );
  createSqliteRecoveryLog(logPath, instanceId, ["directory", "work"]);
  const ownedLog = openSqliteRecoveryLog(logPath);
  const log = wrapLog(ownedLog);
  const coordinator = openSqliteRecoveryCoordinator(logPath);

  async function open(
    reason: "reconcile" | "restore" = "reconcile",
    path = databasePath,
  ): Promise<RecoveredHubStorage> {
    const fence = await coordinator.readCoordinator(instanceId);
    if (!fence.ok) throw new Error(`readCoordinator failed: ${fence.code}`);
    const recovered = await recoverHubStorage(
      {
        databasePath: path,
        instance: {
          instanceId,
          generation: 1,
          manifestDigest: "manifest-digest",
        },
      },
      {
        log,
        coordinator,
        expectedFence: fence.value,
        reason,
      },
    );
    if (!recovered.ok)
      throw new Error(`recoverHubStorage failed: ${recovered.code}`);
    return recovered.value;
  }

  let current = await open("reconcile");

  return {
    dir,
    databasePath,
    db,
    get storage() {
      return current;
    },
    async reopen(reason = "reconcile", path = databasePath) {
      current[Symbol.dispose]();
      current = await open(reason, path);
      return current;
    },
    close() {
      current[Symbol.dispose]();
      ownedLog[Symbol.dispose]();
      coordinator[Symbol.dispose]();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
