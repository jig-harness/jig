// Scope: the way back from this release to an earlier one, by the schema that it
// knows: `provision <configuration> --schema 12`, or 7 for a database that never
// recorded a rollout.
import { Database } from "bun:sqlite";
import { proveLog, verifyStored } from "../storage/connection.ts";
import {
  BEFORE_HEAD_CHANGES,
  BEFORE_ROLLOUTS,
  withoutHeadChanges,
  withoutRollouts,
} from "../storage/schema.ts";
import { readConfig } from "./config.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";

/** What takes each version's later parts away, or names what forbids it. */
const ways: ReadonlyMap<string, (db: Database) => string | undefined> = new Map(
  [
    [String(BEFORE_HEAD_CHANGES), withoutHeadChanges],
    [String(BEFORE_ROLLOUTS), withoutRollouts],
  ],
);

/** Begin a transaction that nobody else can read or write beside, and make the
 * write-ahead log durable in it. SQLite gives this lock only to the one
 * connection that is left, so a Hub that has the database open keeps it from
 * being taken, and nothing is written then. */
function beginAlone(db: Database, databasePath: string) {
  try {
    db.query("SELECT 1 FROM main.sqlite_schema").get();
    db.run("PRAGMA locking_mode=EXCLUSIVE");
    db.run("BEGIN EXCLUSIVE");
    proveLog(databasePath);
  } catch (error) {
    db.run("PRAGMA locking_mode=NORMAL");
    if (db.inTransaction) db.run("ROLLBACK");
    // Closing last folds the log into the main file if it can write. This one
    // cannot, so the log stays as it is.
    using keeper = new Database(databasePath, { readonly: true });
    using look = keeper.prepare("SELECT 1 FROM main.sqlite_schema");
    look.get();
    db.close();
    throw error;
  }
}

export function returnTo(
  databasePath: string,
  takeAway: (db: Database) => string | undefined,
) {
  using db = new Database(databasePath, { readwrite: true, strict: true });
  beginAlone(db, databasePath);
  const used = takeAway(db);
  if (used) {
    db.run("ROLLBACK");
    throw new Refusal(
      "invalid-configuration",
      undefined,
      used === "push_seed_boundary"
        ? "this Hub has an unapplied Push seed. Let Push finish applying it before returning to schema 7"
        : `this Hub has recorded a rollout (${used}), and the release before it cannot repeat that from the recovery log. Go on with this release or a newer one`,
    );
  }
  db.run("COMMIT");
}

export function returnSchema(args: readonly string[]) {
  try {
    const [file, flag, version] = args;
    const takeAway = ways.get(version ?? "");
    if (!file || flag !== "--schema" || !takeAway || args.length !== 3)
      throw new Refusal(
        "invalid-configuration",
        undefined,
        `expected provision <configuration> --schema ${[...ways.keys()].join(" or ")}`,
      );
    const { storage } = checked("invalid-configuration", () =>
      readConfig(file, "provision"),
    );
    if (storage.postgres)
      throw new Refusal(
        "invalid-configuration",
        undefined,
        "no release before this one keeps its database in PostgreSQL",
      );
    checked("storage-unavailable", () => {
      verifyStored(storage);
      returnTo(storage.databasePath, takeAway);
    });
    console.log(JSON.stringify({ schema: Number(version) }));
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
  }
}
