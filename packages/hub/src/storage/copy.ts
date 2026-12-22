import { Database } from "bun:sqlite";
import { closeSync, openSync } from "node:fs";
import { readAlone } from "./alone.ts";

/** Copy the committed state to a new private file. A Hub may keep serving.
 * `alone` leaves out a log beside the file that is not its own. */
export function copyDatabase(
  databasePath: string,
  target: string,
  alone = false,
) {
  closeSync(openSync(target, "wx", 0o600));
  const copy = (db: Database) => db.run("VACUUM INTO ?", [target]);
  if (alone) {
    readAlone(databasePath, copy);
    return;
  }
  using db = new Database(databasePath, { readonly: true });
  db.run("PRAGMA busy_timeout=1000");
  copy(db);
}
