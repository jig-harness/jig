import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type {
  HostedRecoveryLog,
  RecoveryCoordinatorPort,
} from "../../../packages/hub/src/recovery-log/port.ts";
import {
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";

/** The Hub's SQLite recovery log with both of its handles in one object. It is
 * created when it does not exist, which the Hub itself never does. */
export function openLocalRecoveryAnchor(
  path: string,
  {
    instanceId = "hub",
    partitions = ["work"],
  }: { instanceId?: string; partitions?: readonly string[] } = {},
): HostedRecoveryLog & RecoveryCoordinatorPort & Disposable {
  if (!existsSync(path)) createSqliteRecoveryLog(path, instanceId, partitions);
  const log = openSqliteRecoveryLog(path);
  const coordinator = openSqliteRecoveryCoordinator(path);
  return {
    ...log,
    ...coordinator,
    [Symbol.dispose]() {
      coordinator[Symbol.dispose]();
      log[Symbol.dispose]();
    },
  };
}

/** Change the log as no Hub does, and return how many rows changed. `unseen`
 * leaves the main file as it was, like a disk that returns wrong bytes.
 * Otherwise another program has written the file. */
export function damageLog(path: string, statement: string, unseen = false) {
  using _unfolded = unseen ? holdOpen(path) : undefined;
  using db = new Database(path);
  db.run("PRAGMA foreign_keys=OFF");
  const triggers = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type='trigger'",
    )
    .all();
  for (const { name } of triggers) db.run(`DROP TRIGGER ${name}`);
  return db.run(statement).changes;
}

/** SQLite changes the main file when the last writing connection closes. */
function holdOpen(path: string) {
  const reader = new Database(path, { readonly: true });
  reader.query("SELECT 1 FROM coordinator").get();
  return reader;
}
