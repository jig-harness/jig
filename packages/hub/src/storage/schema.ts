/// <reference path="./schema-assets.d.ts" />
// Versioned local Hub schema. The independent recovery log has its own store.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import authority from "./migrations/0001_authority.sql" with { type: "text" };
import inventory from "./migrations/0002_inventory.sql" with { type: "text" };

import recovery from "./migrations/0003_recovery.sql" with { type: "text" };

import origin from "./migrations/0004_origin.sql" with { type: "text" };

import measurement from "./migrations/0005_measurement.sql" with {
  type: "text",
};

import revokedEffects from "./migrations/0006_revoked_effects.sql" with {
  type: "text",
};

import mergeWishes from "./migrations/0007_merge_wishes.sql" with {
  type: "text",
};

import rollouts from "./migrations/0008_rollouts.sql" with { type: "text" };
import workGroups from "./migrations/0009_work_groups.sql" with {
  type: "text",
};
import trimmedLineage from "./migrations/0010_trimmed_lineage.sql" with {
  type: "text",
};
import pushSeed from "./migrations/0011_push_seed.sql" with { type: "text" };
import hostStatusIndex from "./migrations/0012_host_status_index.sql" with {
  type: "text",
};
import headChanges from "./migrations/0013_head_changes.sql" with {
  type: "text",
};
import topicsDecisionsShelf from "./migrations/0014_topics_decisions_shelf.sql" with {
  type: "text",
};

import {
  BACKUP_APPLICATION_ID,
  HUB_APPLICATION_ID,
  HUB_SCHEMA_VERSION,
} from "./version.ts";

// Preserved versioned steps: an upgrade adds a new file and never edits an
// earlier one, so each predecessor keeps the baseline it was released with. The
// PostgreSQL schema is made from the same steps. The change note of a new step
// says whether a way back exists after the release has served
// (changes/README.md, "Writing one").
export const migrations: readonly string[] = [
  authority,
  inventory,
  recovery,
  origin,
  measurement,
  revokedEffects,
  mergeWishes,
  rollouts,
  workGroups,
  trimmedLineage,
  pushSeed,
  hostStatusIndex,
  headChanges,
  topicsDecisionsShelf,
];

const ROLLOUT_TABLES = [
  "rollout_audit",
  "rollout_handover",
  "rollout_switch",
  "rollout_inventory",
  "rollout_revocation",
  "rollout_transition",
  "rollout_manifest",
  "rollout_state",
] as const;

const TRIMMED_LINEAGE_INDEXES = [
  "trimmed_run",
  "trimmed_parent",
  "trimmed_event",
  "trimmed_unlinked",
] as const;

export const TOPIC_TABLES = [
  "topics_used",
  "entry_comment",
  "citation",
  "topic_shelf",
  "shelf_version",
  "shelf_banned",
  "shelf_item",
  "subject_link",
  "ask_cause",
  "ask_link",
  "ask_answer",
  "ask_revision",
  "ask",
  "topic_lead",
  "topic_member",
  "topic",
] as const;

/** The version whose release can open a database that `withoutTopics` left. */
export const BEFORE_TOPICS = 13;

function topicsUsed(db: Database): string | undefined {
  const version = Number(db.query("PRAGMA main.user_version").values()[0]?.[0]);
  if (version < 14) return undefined;
  return TOPIC_TABLES.find((table) =>
    db.query(`SELECT 1 FROM ${table} LIMIT 1`).get(),
  );
}

function dropTopics(db: Database) {
  for (const table of TOPIC_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
}

/** The version whose release can open a database that `withoutHeadChanges`
 * left. */
export const BEFORE_HEAD_CHANGES = 12;

function dropHeadChanges(db: Database) {
  for (const trigger of [
    "head_change_read",
    "head_change_gone",
    "forge_read_stable",
  ])
    db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
  db.exec("DROP VIEW IF EXISTS forge_head");
  db.exec("DROP TABLE IF EXISTS head_change");
  db.exec("DROP INDEX IF EXISTS forge_read");
}

/** Check that the database has the schema of this version now, and say so. */
function stampReturned(db: Database, version: number) {
  assert(schema(db) === expectedSchemas()[version - 1], "Hub schema mismatch");
  db.exec(`PRAGMA main.user_version = ${version}`);
}

/** Take the empty topic, decision and shelf tables away again, so that the
 * release before them opens this database. Once `topics_used` has a row the
 * recovery log may hold entries that release cannot repeat, even if all data
 * rows were later deleted, so nothing is changed and the table is named. */
export function withoutTopics(db: Database): string | undefined {
  const used = topicsUsed(db);
  if (used) return used;
  dropTopics(db);
  stampReturned(db, BEFORE_TOPICS);
  return undefined;
}

/** Take the kept changes of each head away again, so that the release before
 * them opens this database. When schema 14 tables are present they must be
 * empty and unused (`topics_used`), or nothing is changed and the table is
 * named. */
export function withoutHeadChanges(db: Database): string | undefined {
  const used = topicsUsed(db);
  if (used) return used;
  dropTopics(db);
  dropHeadChanges(db);
  stampReturned(db, BEFORE_HEAD_CHANGES);
  return undefined;
}

/** The version whose release can open a database that `withoutRollouts` left. */
export const BEFORE_ROLLOUTS = 7;

/** Take the empty rollout tables away again, so that the release before them
 * opens this database. A row in one (or in `topics_used`) is also in the
 * recovery log, which that release cannot repeat, so then nothing is changed
 * and the table is named. */
export function withoutRollouts(db: Database): string | undefined {
  const topicUsed = topicsUsed(db);
  if (topicUsed) return topicUsed;
  const used = ROLLOUT_TABLES.find((table) =>
    db.query(`SELECT 1 FROM ${table} LIMIT 1`).get(),
  );
  if (used) return used;
  const version = Number(db.query("PRAGMA user_version").values()[0]?.[0]);
  if (
    version >= 11 &&
    db.query("SELECT 1 FROM push_seed_boundary LIMIT 1").get()
  )
    return "push_seed_boundary";
  dropTopics(db);
  dropHeadChanges(db);
  db.exec("DROP INDEX IF EXISTS host_status_observed");
  db.exec("DROP INDEX IF EXISTS open_work_groups");
  db.exec("DROP INDEX IF EXISTS work_tracker_assignee");
  db.exec("DROP INDEX IF EXISTS work_forge_assignee");
  db.exec("DROP INDEX IF EXISTS work_pickup_labels");
  db.exec("DROP INDEX IF EXISTS work_legacy_assignee");
  for (const index of TRIMMED_LINEAGE_INDEXES)
    db.exec(`DROP INDEX IF EXISTS ${index}`);
  if (version >= 10)
    db.exec("ALTER TABLE trimmed_evidence DROP COLUMN lineage");
  if (version >= 9) db.exec("ALTER TABLE source_item DROP COLUMN assignee_id");
  for (const table of ROLLOUT_TABLES) db.exec(`DROP TABLE ${table}`);
  db.exec("DROP TABLE IF EXISTS push_seed_capture");
  db.exec("DROP TABLE IF EXISTS push_seed_boundary");
  stampReturned(db, BEFORE_ROLLOUTS);
  return undefined;
}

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

export function requireHubSchema(
  db: Database,
  applicationId = HUB_APPLICATION_ID,
) {
  const id = db.query("PRAGMA main.application_id").values()[0]?.[0];
  const version = Number(db.query("PRAGMA main.user_version").values()[0]?.[0]);
  assert(Number(id) === applicationId, "foreign SQLite database");
  // A backup may be older than this program. Its restore upgrades it.
  assert(
    version === HUB_SCHEMA_VERSION ||
      (applicationId === BACKUP_APPLICATION_ID &&
        version >= 1 &&
        version < HUB_SCHEMA_VERSION),
    "unsupported Hub schema version",
  );
  assert(schema(db) === expectedSchemas()[version - 1], "Hub schema mismatch");
}

export function migrateHub(
  db: Database,
  beforeCommit?: () => void,
  applicationId = HUB_APPLICATION_ID,
) {
  const expected = expectedSchemas();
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
      db.exec(`PRAGMA main.application_id = ${HUB_APPLICATION_ID}`);
    } else {
      assert(id === applicationId, "foreign SQLite database");
      assert(
        version && version >= 1 && version <= migrations.length,
        `unsupported Hub version ${version}`,
      );
      assert(schema(db) === expected[version - 1], "Hub schema mismatch");
    }
    for (const sql of migrations.slice(version)) db.exec(sql);
    assert(
      schema(db) === expected[migrations.length - 1],
      "Hub schema after migration mismatch",
    );
    if (version !== migrations.length) {
      db.exec(`PRAGMA main.user_version = ${migrations.length}`);
      beforeCommit?.();
    }
  }).immediate();
}
