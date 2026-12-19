/// <reference path="./schema-assets.d.ts" />
// Versioned local Hub schema. The independent recovery log has its own store.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import authority from "./migrations/0001_authority.sql" with { type: "text" };
import inventory from "./migrations/0002_inventory.sql" with { type: "text" };

const applicationId = 0x4a485542; // JHUB
// Preserved versioned steps: an upgrade adds a new file and never edits an
// earlier one, so each predecessor keeps the baseline it was released with.
const migrations = [authority, inventory];

function schema(db: Database) {
  return JSON.stringify(
    db
      .query(
        "SELECT type,name,sql FROM main.sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name",
      )
      .values(),
  );
}

// Compare the actual definitions, including partial indexes and triggers, before
// trusting a version stamp. Each baseline comes from the preserved steps.
export const HUB_SCHEMA_VERSION = migrations.length;
let baselines: string[] | undefined;
function baseline(version: number) {
  if (baselines) return baselines[version - 1];
  using db = new Database(":memory:");
  baselines = migrations.map((sql) => {
    db.exec(sql);
    return schema(db);
  });
  return baselines[version - 1];
}

export function requireHubSchema(db: Database) {
  const id = db.query("PRAGMA main.application_id").values()[0]?.[0];
  const version = db.query("PRAGMA main.user_version").values()[0]?.[0];
  assert(Number(id) === applicationId, "foreign SQLite database");
  assert(
    Number(version) === migrations.length,
    "unsupported Hub schema version",
  );
  assert(schema(db) === baseline(migrations.length), "Hub schema mismatch");
}

export function migrateHub(db: Database, beforeCommit?: () => void) {
  db.exec("PRAGMA foreign_keys = ON");
  db.transaction(() => {
    const id = db
      .query<{ application_id: number }, []>("PRAGMA main.application_id")
      .get()?.application_id;
    const version = db
      .query<{ user_version: number }, []>("PRAGMA main.user_version")
      .get()?.user_version;
    if (
      id === 0 &&
      version === 0 &&
      !db.query("SELECT 1 FROM main.sqlite_schema LIMIT 1").get()
    ) {
      db.exec(`PRAGMA main.application_id = ${applicationId}`);
    } else {
      assert(id === applicationId, "foreign SQLite database");
      assert(
        version && version >= 1 && version <= migrations.length,
        `unsupported Hub version ${version}`,
      );
      assert(schema(db) === baseline(version), "Hub schema mismatch");
    }
    for (const sql of migrations.slice(version)) db.exec(sql);
    assert(
      schema(db) === baseline(migrations.length),
      "Hub schema after migration mismatch",
    );
    if (version !== migrations.length) {
      db.exec(`PRAGMA main.user_version = ${migrations.length}`);
      beforeCommit?.();
    }
  }).immediate();
}
