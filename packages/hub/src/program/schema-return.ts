// Scope: the way back from this release to an earlier one, by the schema that it
// knows: `provision <configuration> --schema 13` (before topics), 12 (before
// head changes), or 7 for a database that never recorded topics or a rollout.
import type { Database } from "bun:sqlite";
import { verifyStored } from "../storage/connection.ts";
import { runAlone } from "../storage/program.ts";
import {
  BEFORE_HEAD_CHANGES,
  BEFORE_ROLLOUTS,
  BEFORE_TOPICS,
  TOPIC_TABLES,
  withoutHeadChanges,
  withoutRollouts,
  withoutTopics,
} from "../storage/schema.ts";
import { readConfig } from "./config.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";

/** What takes each version's later parts away, or names what forbids it. */
const ways: ReadonlyMap<string, (db: Database) => string | undefined> = new Map(
  [
    [String(BEFORE_TOPICS), withoutTopics],
    [String(BEFORE_HEAD_CHANGES), withoutHeadChanges],
    [String(BEFORE_ROLLOUTS), withoutRollouts],
  ],
);

const TOPIC_TABLE_SET: ReadonlySet<string> = new Set(TOPIC_TABLES);

export function returnTo(
  databasePath: string,
  takeAway: (db: Database) => string | undefined,
) {
  runAlone(
    databasePath,
    (db) => {
      const used = takeAway(db);
      if (used)
        throw new Refusal(
          "invalid-configuration",
          undefined,
          used === "push_seed_boundary"
            ? "this Hub has an unapplied Push seed. Let Push finish applying it before returning to schema 7"
            : TOPIC_TABLE_SET.has(used)
              ? `this Hub has recorded topics or shelf data (${used}), and the release before it cannot repeat that from the recovery log. Go on with this release or a newer one`
              : `this Hub has recorded a rollout (${used}), and the release before it cannot repeat that from the recovery log. Go on with this release or a newer one`,
        );
    },
    { strict: true },
  );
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
