import { chmodSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { dropped } from "../../shared/dropped.ts";
import { attempt, type Outcome } from "../../shared/outcome.ts";
import { DAY_MS } from "../core/host-wire.ts";
import { type HubSqlite, openHubSqlite } from "./sqlite.ts";

export const BACKUP_JOB = "backup";
export const BACKUP_EVERY_MS = DAY_MS;
export const DATABASE_FILE = "hub.sqlite";
const BACKUP_FILE = "enrollment-backup.sqlite";

// These are the nonrebuildable tables. A restored hub requests backfill since
// its checkpoint table is empty. The claims it granted are kept, but not its
// quarantine: a restored copy's claims may predate grants made since, so it
// enters the quarantine again when it starts.
const BACKED_UP = [
  "hub_identity",
  "hub_enrollments",
  "hub_enrollment_audit",
  "hub_viewer_grants",
  "hub_claims",
  "owner_leases",
  "owner_disables",
];

export function backupEnrollment(sqlite: HubSqlite): Outcome<string> {
  const directory = dirname(sqlite.client.filename);
  const target = join(directory, BACKUP_FILE);
  const scratch = join(directory, `.${BACKUP_FILE}.${crypto.randomUUID()}`);
  const opened = openHubSqlite(scratch);
  if (!opened.ok) {
    removeScratch(scratch);
    return opened;
  }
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
  if (!made.ok) {
    const closed = attempt(
      "unavailable",
      "could not close the enrollment backup",
      () => copy.close(),
    );
    if (!closed.ok)
      dropped(closed.failure, "the backup's original failure is preserved");
    removeScratch(scratch);
  }
  return made;
}

function removeScratch(scratch: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    const removed = attempt(
      "unavailable",
      "could not remove the incomplete enrollment backup",
      () => rmSync(scratch + suffix, { force: true }),
    );
    if (!removed.ok)
      dropped(removed.failure, "the backup's original failure is preserved");
  }
}
