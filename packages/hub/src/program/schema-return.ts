// Scope: the way back from this release to the one before it, for a database that
// never recorded a rollout: `provision <configuration> --schema 7`.
import { Database } from "bun:sqlite";
import { verifyStored } from "../storage/connection.ts";
import { BEFORE_ROLLOUTS, withoutRollouts } from "../storage/schema.ts";
import { readConfig } from "./config.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";

function returnTo(databasePath: string) {
  using db = new Database(databasePath, { readwrite: true, strict: true });
  // A Hub that has the database open keeps this lock from being taken.
  db.run("PRAGMA locking_mode=EXCLUSIVE");
  db.run("BEGIN EXCLUSIVE");
  const used = withoutRollouts(db);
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
    if (
      !file ||
      flag !== "--schema" ||
      version !== String(BEFORE_ROLLOUTS) ||
      args.length !== 3
    )
      throw new Refusal(
        "invalid-configuration",
        undefined,
        `expected provision <configuration> --schema ${BEFORE_ROLLOUTS}`,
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
      returnTo(storage.databasePath);
    });
    console.log(JSON.stringify({ schema: BEFORE_ROLLOUTS }));
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
  }
}
