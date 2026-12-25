import type { Database } from "bun:sqlite";
import { closeSync, openSync } from "node:fs";
import { readAlone } from "./alone.ts";
import { openToRead } from "./origin.ts";

/** Copy the committed state to a new private file. A Hub may keep serving.
 * `alone` leaves out a log beside the file that is not its own. */
export function copyDatabase(
  databasePath: string,
  target: string,
  alone = false,
  waitMs?: number,
) {
  closeSync(openSync(target, "wx", 0o600));
  const copy = (db: Database) => db.run("VACUUM INTO ?", [target]);
  if (alone) {
    readAlone(databasePath, copy);
    return;
  }
  using db = openToRead(databasePath, waitMs);
  copy(db);
}
