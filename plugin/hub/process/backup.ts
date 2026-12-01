import { chmodSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { attempt, type Outcome } from "../../shared/outcome.ts";
import { DAY_MS } from "../core/host-wire.ts";
import { type HubSqlite, openHubSqlite } from "./sqlite.ts";

export const BACKUP_JOB = "backup";
export const BACKUP_EVERY_MS = DAY_MS;
export const DATABASE_FILE = "hub.sqlite";
const BACKUP_FILE = "enrollment-backup.sqlite";

// These are the nonrebuildable tables. A restored hub requests backfill since
// its checkpoint table is empty.
const BACKED_UP = ["hub_identity", "hub_enrollments", "hub_enrollment_audit"];

export function backupEnrollment(sqlite: HubSqlite): Outcome<string> {
  const directory = dirname(sqlite.client.filename);
  const target = join(directory, BACKUP_FILE);
  const scratch = join(directory, `.${BACKUP_FILE}.${crypto.randomUUID()}`);
  const opened = openHubSqlite(scratch);
  if (!opened.ok) return opened;
  const copy = opened.value;
  const made = attempt(
    "unavailable",
    "could not back up hub enrollments",
    () => {
      chmodSync(scratch, 0o600);
      copy.client
        .query("ATTACH DATABASE ? AS source")
        .run(sqlite.client.filename);
      copy.client.transaction(() => {
        for (const table of BACKED_UP)
          copy.client.run(
            `INSERT INTO main.${table} SELECT * FROM source.${table}`,
          );
      })();
      copy.client.run("DETACH DATABASE source");
      // Make the copy self-contained before publishing its database file.
      copy.client.run("PRAGMA journal_mode = DELETE");
      copy.close();
      renameSync(scratch, target);
      return target;
    },
  );
  copy.close();
  rmSync(scratch, { force: true });
  return made;
}
