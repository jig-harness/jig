import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { recoveryRows } from "../../packages/hub/src/storage/row-changes.ts";
import { migrateHub } from "../../packages/hub/src/storage/schema.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";

function seedV1(db: Database) {
  db.exec(
    readFileSync(
      new URL("../../design/hub-storage/fixtures/hub-v1.sql", import.meta.url),
      "utf8",
    ),
  );
  db.exec(`PRAGMA application_id = 0x4a485542;
    PRAGMA user_version = 1;
    INSERT INTO instance_root VALUES (1,'sample',1,'manifest',0);
    INSERT INTO partition_head VALUES ('work','work',1,'a','digest'),('directory','directory',0,NULL,NULL);
    INSERT INTO replay VALUES ('user','OP-SRC-05','key','work','digest','a','accepted',NULL,'message',1)`);
}

function checkCurrent(db: Database) {
  expect(db.query("PRAGMA application_id").get()).toEqual({
    application_id: 0x4a485542,
  });
  expect(db.query("PRAGMA user_version").get()).toEqual({
    user_version: HUB_SCHEMA_VERSION,
  });
  expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  expect(db.query("SELECT * FROM source_item").all()).toEqual([]);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
}

test("preserved migration steps match the current schema inputs", () => {
  using migrated = new Database(":memory:");
  migrateHub(migrated);
  using defined = new Database(":memory:");
  for (const file of [
    "authority.sql",
    "inventory.sql",
    "recovery.sql",
    "origin.sql",
    "measurement.sql",
    "merge-wishes.sql",
    "rollouts.sql",
    "work-groups.sql",
    "trimmed-lineage.sql",
    "push-seed.sql",
    "host-status-index.sql",
    "head-changes.sql",
    "topics-decisions-shelf.sql",
  ])
    defined.exec(
      readFileSync(
        new URL(`../../design/hub-storage/${file}`, import.meta.url),
        "utf8",
      ),
    );
  const schema =
    "SELECT type,name,sql FROM main.sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name";
  expect(migrated.query(schema).values()).toEqual(
    defined.query(schema).values(),
  );
});

test("empty creation and reopening a Hub image", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  checkCurrent(db);
  expect(db.query("SELECT * FROM instance_root").all()).toEqual([]);
  using reopened = Database.deserialize(db.serialize());
  migrateHub(reopened);
  checkCurrent(reopened);
});

test("upgrade preserves Hub identity, work sequence and replay outcome", () => {
  using db = new Database(":memory:");
  seedV1(db);
  migrateHub(db);
  checkCurrent(db);
  expect(
    db
      .query(
        `SELECT instance_id, applied_seq, outcome FROM instance_root, partition_head JOIN replay USING(p) WHERE retry_key='key'`,
      )
      .get(),
  ).toEqual({ instance_id: "sample", applied_seq: 1, outcome: "accepted" });
});

const migration = (name: string) =>
  readFileSync(
    new URL(
      `../../packages/hub/src/storage/migrations/${name}.sql`,
      import.meta.url,
    ),
    "utf8",
  );

test("rows and log entries from before a column was added stay readable", () => {
  using old = new Database(":memory:");
  for (const step of ["0001_authority", "0002_inventory", "0003_recovery"])
    old.exec(migration(step));
  old.exec(migration("0004_origin"));
  old.exec(`PRAGMA application_id = 0x4a485542;
    PRAGMA user_version = 4;
    INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
      VALUES ('work','host','["result"]',1,'item',1,'complete','{}')`);
  migrateHub(old);
  using db = Database.deserialize(old.serialize(), { safeIntegers: true });
  const boundaries = () =>
    db.query("SELECT revision,boundary FROM observation").all();
  expect(boundaries()).toEqual([{ revision: 1n, boundary: null }]);

  const cells = (revision: number, coverage: string) => {
    const none = Array.from({ length: 8 }, () => null);
    const named = ["work", "host", '["result"]', revision, "item", null, 1];
    return JSON.stringify([...named, coverage, ...none, "{}"]);
  };
  const entry = (
    table_name: string,
    before_row: string | null,
    after_row: string | null,
  ) =>
    new TextEncoder().encode(
      JSON.stringify([{ after_row, before_row, table_name }]),
    );
  const rows = recoveryRows(db);
  rows.apply("work", entry("observation", null, cells(2, "partial")));
  rows.apply(
    "work",
    entry("observation", cells(2, "partial"), cells(2, "complete")),
  );
  expect(boundaries()).toHaveLength(2);
  rows.apply("work", entry("observation", cells(2, "complete"), null));
  expect(boundaries()).toEqual([{ revision: 1n, boundary: null }]);
  // A row of any other length is damage, also in a table that has grown.
  expect(() =>
    rows.apply("work", entry("observation", null, '["work","host"]')),
  ).toThrow("invalid recovery row change");
  expect(() =>
    rows.apply("work", entry("token_line", null, '["work","host"]')),
  ).toThrow("invalid recovery row change");
});

test("a recorded trimmed row from before its lineage reads as one without it", () => {
  using fresh = new Database(":memory:");
  migrateHub(fresh);
  using db = Database.deserialize(fresh.serialize(), { safeIntegers: true });
  const old = JSON.stringify([
    "work",
    "host",
    '["result"]',
    1,
    "run",
    "[]",
    "sha256:digest",
    1,
    0,
  ]);
  recoveryRows(db).apply(
    "work",
    new TextEncoder().encode(
      JSON.stringify([
        { after_row: old, before_row: null, table_name: "trimmed_evidence" },
      ]),
    ),
  );
  expect(db.query("SELECT kind,lineage FROM trimmed_evidence").all()).toEqual([
    { kind: "run", lineage: null },
  ]);
});

test("interruption rolls back inventory and version together before retry", () => {
  using db = new Database(":memory:");
  seedV1(db);
  expect(() =>
    migrateHub(db, () => {
      checkCurrent(db);
      throw new Error("interrupted");
    }),
  ).toThrow("interrupted");
  using reopened = Database.deserialize(db.serialize());
  expect(reopened.query("PRAGMA user_version").get()).toEqual({
    user_version: 1,
  });
  expect(
    reopened
      .query("SELECT name FROM sqlite_schema WHERE name='source_item'")
      .all(),
  ).toEqual([]);
  migrateHub(reopened);
  checkCurrent(reopened);
  expect(reopened.query("SELECT outcome FROM replay").get()).toEqual({
    outcome: "accepted",
  });
});

for (const version of [-1, 0, HUB_SCHEMA_VERSION + 1]) {
  test(`reject unsupported Hub version ${version} without writes`, () => {
    using db = new Database(":memory:");
    seedV1(db);
    db.exec(`PRAGMA user_version = ${version}`);
    const before = db.serialize();
    expect(() => migrateHub(db)).toThrow(/unsupported/i);
    expect(db.serialize()).toEqual(before);
  });
}

for (const sql of [
  "CREATE TABLE unrelated(id INTEGER)",
  "PRAGMA application_id = 42",
  "PRAGMA user_version = 1",
]) {
  test(`refuse foreign state without writes: ${sql}`, () => {
    using db = new Database(":memory:");
    db.exec(sql);
    const before = db.serialize();
    expect(() => migrateHub(db)).toThrow(/foreign/i);
    expect(db.serialize()).toEqual(before);
  });
}

test("message uniqueness catches a duplicate even with distinct retry and operation keys", () => {
  using db = new Database(":memory:");
  seedV1(db);
  migrateHub(db);
  const duplicate = () =>
    db.exec(
      "INSERT INTO replay VALUES ('user','OP-SRC-05','other','work','digest','b','accepted',NULL,'message',2)",
    );
  expect(duplicate).toThrow(
    /UNIQUE constraint failed: replay.caller, replay.operation, replay.message_id/,
  );
  db.exec("DROP INDEX replay_message");
  duplicate();
  expect(
    db
      .query(
        "SELECT message_id FROM replay GROUP BY caller,operation,message_id HAVING count(*) > 1",
      )
      .get(),
  ).toEqual({ message_id: "message" });
  expect(() => migrateHub(db)).toThrow(/schema mismatch/i);
});

function seedV4(db: Database) {
  for (const name of [
    "0001_authority.sql",
    "0002_inventory.sql",
    "0003_recovery.sql",
    "0004_origin.sql",
  ])
    db.exec(
      readFileSync(
        new URL(
          `../../packages/hub/src/storage/migrations/${name}`,
          import.meta.url,
        ),
        "utf8",
      ),
    );
  db.exec(`PRAGMA application_id = 0x4a485542;
    PRAGMA user_version = 4;
    INSERT INTO instance_root VALUES (1,'sample',1,'manifest',0);
    INSERT INTO partition_head VALUES ('work','work',0,NULL,NULL),('directory','directory',0,NULL,NULL);
    INSERT INTO work_order VALUES ('work','w','target',1,1,NULL,1,'{}');
    INSERT INTO attempt VALUES ('work','w',1,'host','boot',1,'lease',1000,NULL,NULL,NULL,1);
    INSERT INTO effect VALUES ('work','r','w',1,NULL,'launch','{}','digest',1000,'reserved','{}',NULL);
    INSERT INTO exclusive_target VALUES ('work','branch','ref','w',1,'r');
    INSERT INTO effect_recovery VALUES ('work','r',1,999,NULL,NULL,NULL);
    INSERT INTO effect_evidence VALUES ('work','r',1,'digest')`);
}

test("an upgrade from version 4 keeps effects with their targets, recovery rows and evidence", () => {
  using db = new Database(":memory:");
  seedV4(db);
  const rows = () =>
    ["effect", "exclusive_target", "effect_recovery", "effect_evidence"].map(
      (table) => db.query(`SELECT * FROM ${table}`).all(),
    );
  const before = rows();
  expect(before.flat()).toHaveLength(4);
  const escalate = () =>
    db.run("UPDATE effect SET status='escalated' WHERE reservation='r'");
  expect(escalate).toThrow(/CHECK constraint/);
  migrateHub(db);
  checkCurrent(db);
  expect(rows()).toEqual(before);
  // A reservation that nobody consumed can now wait for the owner.
  escalate();
  expect(() => db.run("UPDATE effect SET status='confirmed-absent'")).toThrow(
    /CHECK constraint/,
  );
});

test("a directory entry writes to work only to escalate the open effect of a revoked host", () => {
  const apply = (
    enabled: number,
    changes: Readonly<Record<string, string>>,
    partition = "directory",
  ) => {
    using seeded = new Database(":memory:");
    seedV4(seeded);
    migrateHub(seeded);
    seeded.exec(
      `INSERT INTO access_revision VALUES ('directory','host',1,'boot','scope','{}',999,${enabled})`,
    );
    using db = Database.deserialize(seeded.serialize(), { safeIntegers: true });
    const columns = db
      .query<{ name: string }, []>("PRAGMA table_info(effect)")
      .all()
      .map(({ name }) => name);
    const [before] = db
      .query(`SELECT json_array(${columns.join()}) FROM effect`)
      .values() as [[string]];
    const after = (JSON.parse(before[0]) as unknown[]).map(
      (cell, at) => changes[columns[at] ?? ""] ?? cell,
    );
    const change = {
      after_row: JSON.stringify(after),
      before_row: before[0],
      table_name: "effect",
    };
    recoveryRows(db).apply(
      partition,
      new TextEncoder().encode(JSON.stringify([change])),
    );
    return db.query("SELECT status FROM effect").values();
  };
  const escalated = {
    status: "escalated",
    evidence: '{"reason":"host-revoked"}',
  };
  expect(apply(0, escalated)).toEqual([["escalated"]]);
  const refused = /invalid recovery row change/;
  expect(() => apply(1, escalated)).toThrow(refused);
  expect(() => apply(0, { status: "abandoned" })).toThrow(refused);
  expect(() => apply(0, { ...escalated, digest: "other" })).toThrow(refused);
  expect(() => apply(0, escalated, "tracker:sample")).toThrow(refused);
});
