/// <reference path="./schema-assets.d.ts" />
// Versioned local Hub schema. The independent recovery log has its own store.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import authority from "./migrations/0001_authority.sql" with { type: "text" };
import inventory from "./migrations/0002_inventory.sql" with { type: "text" };

import recovery from "./migrations/0003_recovery.sql" with { type: "text" };

import origin from "./migrations/0004_origin.sql" with { type: "text" };

import revokedEffects from "./migrations/0005_revoked_effects.sql" with {
  type: "text",
};

import {
  BACKUP_APPLICATION_ID,
  HUB_APPLICATION_ID,
  HUB_SCHEMA_VERSION,
} from "./version.ts";

// Preserved versioned steps: an upgrade adds a new file and never edits an
// earlier one, so each predecessor keeps the baseline it was released with.
const migrations = [authority, inventory, recovery, origin, revokedEffects];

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
let expected: string[] | undefined;

function expectedSchemas(): readonly string[] {
  if (expected !== undefined) return expected;
  using db = new Database(":memory:");
  expected = migrations.map((sql) => {
    db.exec(sql);
    return schema(db);
  });
  return expected;
}

function storedSchema(db: Database) {
  return {
    id: db
      .query<{ application_id: number }, []>("PRAGMA main.application_id")
      .get()?.application_id,
    version: db
      .query<{ user_version: number }, []>("PRAGMA main.user_version")
      .get()?.user_version,
  };
}

/** Apply the preserved steps after `version`, then stamp the current one. */
function runMigrations(
  db: Database,
  version: number,
  beforeCommit?: () => void,
) {
  const expected = expectedSchemas();
  for (const sql of migrations.slice(version)) db.exec(sql);
  assert(
    schema(db) === expected[migrations.length - 1],
    "Hub schema after migration mismatch",
  );
  if (version !== migrations.length) {
    db.exec(`PRAGMA main.user_version = ${migrations.length}`);
    beforeCommit?.();
  }
}

export function requireHubSchema(
  db: Database,
  applicationId = HUB_APPLICATION_ID,
) {
  const { id, version } = storedSchema(db);
  const current = Number(version);
  assert(Number(id) === applicationId, "foreign SQLite database");
  if (applicationId === BACKUP_APPLICATION_ID) {
    // A marked backup may come from an earlier schema; restore upgrades it.
    assert(
      current >= 1 && current <= HUB_SCHEMA_VERSION,
      "unsupported Hub schema version",
    );
    assert(
      schema(db) === expectedSchemas()[current - 1],
      "Hub schema mismatch",
    );
    return;
  }
  assert(current === HUB_SCHEMA_VERSION, "unsupported Hub schema version");
  assert(schema(db) === expectedSchemas().at(-1), "Hub schema mismatch");
}

/** Upgrade a marked backup to the current schema and open it as a Hub copy.
 * The restore command is the only caller that accepts a backup's mark. */
export function upgradeBackup(db: Database) {
  db.exec("PRAGMA foreign_keys = ON");
  db.transaction(() => {
    const { id, version } = storedSchema(db);
    assert(id === BACKUP_APPLICATION_ID, "not a Hub backup");
    assert(
      version !== undefined && version >= 1 && version <= migrations.length,
      `unsupported Hub version ${version}`,
    );
    assert(
      schema(db) === expectedSchemas()[version - 1],
      "Hub schema mismatch",
    );
    runMigrations(db, version);
    db.exec(`PRAGMA main.application_id = ${HUB_APPLICATION_ID}`);
  }).immediate();
}

export function migrateHub(db: Database, beforeCommit?: () => void) {
  db.exec("PRAGMA foreign_keys = ON");
  db.transaction(() => {
    const { id, version } = storedSchema(db);
    if (
      id === 0 &&
      version === 0 &&
      !db.query("SELECT 1 FROM main.sqlite_schema LIMIT 1").get()
    ) {
      db.exec(`PRAGMA main.application_id = ${HUB_APPLICATION_ID}`);
    } else {
      assert(id === HUB_APPLICATION_ID, "foreign SQLite database");
      assert(
        version && version >= 1 && version <= migrations.length,
        `unsupported Hub version ${version}`,
      );
      assert(
        schema(db) === expectedSchemas()[version - 1],
        "Hub schema mismatch",
      );
    }
    runMigrations(db, version ?? 0, beforeCommit);
  }).immediate();
}
