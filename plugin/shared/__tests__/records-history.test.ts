import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeDatabase,
  openDatabase,
  openKnownColumns,
  openReader,
  openReadOnly,
} from "../records/db.ts";

const root = mkdtempSync(join(tmpdir(), "records-history-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const first = {
  sql: "CREATE TABLE records (id INTEGER PRIMARY KEY);",
  additive: false,
};
const main = {
  sql: "ALTER TABLE records ADD COLUMN result_until TEXT;",
  additive: true,
};
const branch = {
  sql: "CREATE TABLE pickup_claims (id INTEGER PRIMARY KEY);",
  additive: true,
};

test("a legacy user table resembling SQLite's reserved prefix is still compared", () => {
  const path = join(root, "legacy-extra-prefix.sqlite");
  const db = new Database(path);
  db.run(first.sql);
  db.run("CREATE TABLE sqliteX_branch (id INTEGER)");
  db.run("PRAGMA user_version = 1");
  db.close();
  const opened = openDatabase({ path, migrations: [first] });
  expect(opened.ok).toBe(false);
  closeDatabase(path);
});

test("refuses divergent migration SQL at the same version, including cached and read-only opens", () => {
  const path = join(root, "collision.sqlite");
  expect(openDatabase({ path, migrations: [first, branch] }).ok).toBe(true);
  for (const open of [openDatabase, openReadOnly]) {
    const result = open({ path, migrations: [first, main] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.reason).toContain("migration 2");
  }
  closeDatabase(path);
  expect(openDatabase({ path, migrations: [first, main] }).ok).toBe(false);
});

test("a legacy collision is refused without stamping or repairing it", () => {
  const path = join(root, "legacy-collision.sqlite");
  const db = new Database(path);
  db.run(first.sql);
  db.run(branch.sql);
  db.run("PRAGMA user_version = 2");
  for (const open of [openDatabase, openReadOnly]) {
    const result = open({ path, migrations: [first, main] });
    expect(result.ok).toBe(false);
  }
  expect(
    db
      .query("SELECT name FROM sqlite_master WHERE name = 'db_migrations'")
      .get(),
  ).toBeNull();
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
  db.close();
});

test("schema-verified legacy baselines preserve rows and refuse later SQL divergence", () => {
  const path = join(root, "legacy.sqlite");
  const db = new Database(path);
  db.run(first.sql);
  db.run("INSERT INTO records VALUES (41)");
  db.run("PRAGMA user_version = 1");
  db.close();
  const opened = openDatabase({ path, migrations: [first, main] });
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;
  expect(opened.value.query("SELECT id FROM records").all()).toEqual([
    { id: 41 },
  ]);
  expect(
    opened.value
      .query("SELECT version, evidence FROM db_migrations ORDER BY version")
      .all(),
  ).toEqual([
    { version: 1, evidence: "schema" },
    { version: 2, evidence: "applied" },
  ]);
  closeDatabase(path);
  expect(
    openDatabase({
      path,
      migrations: [{ ...first, sql: first.sql + " -- changed" }, main],
    }).ok,
  ).toBe(false);
});

test("accepts a declared equivalent history without rewriting db_migrations, preserving older-release compatibility and forward upgrades", () => {
  const path = join(root, "equivalent.sqlite");
  const seeded = openDatabase({ path, migrations: [first, branch, main] });
  expect(seeded.ok).toBe(true);
  if (!seeded.ok) return;
  seeded.value.run(
    "INSERT INTO records (id, result_until) VALUES (7, 'later')",
  );
  seeded.value.run("INSERT INTO pickup_claims (id) VALUES (9)");
  seeded.value.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const beforeDigests = seeded.value
    .query("SELECT version, digest FROM db_migrations ORDER BY version")
    .all();
  closeDatabase(path);

  const beforeBytes = readFileSync(path);
  const spec = {
    path,
    migrations: [first, main, branch],
    equivalentHistories: [{ fromVersion: 2, migrations: [branch, main] }],
  };

  const ro = openReadOnly(spec);
  expect(ro.ok).toBe(true);
  if (!ro.ok || ro.value === null) return;
  expect(ro.value.behind).toBe(false);
  expect(
    ro.value.db
      .query("SELECT version, digest FROM db_migrations ORDER BY version")
      .all(),
  ).toEqual(beforeDigests);
  ro.value.db.close();
  expect(readFileSync(path).equals(beforeBytes)).toBe(true);

  const reader = openReader(spec);
  expect(reader.ok).toBe(true);
  if (!reader.ok) return;
  expect(
    reader.value
      .query("SELECT version, digest FROM db_migrations ORDER BY version")
      .all(),
  ).toEqual(beforeDigests);
  closeDatabase(path);

  const known = openKnownColumns(spec, { records: ["id", "result_until"] });
  expect(known.ok).toBe(true);
  if (!known.ok) return;
  expect(
    known.value
      .query("SELECT version, digest FROM db_migrations ORDER BY version")
      .all(),
  ).toEqual(beforeDigests);
  closeDatabase(path);

  const writable = openDatabase(spec);
  expect(writable.ok).toBe(true);
  if (!writable.ok) return;
  writable.value.run(
    "INSERT INTO records (id, result_until) VALUES (8, 'now')",
  );
  expect(
    writable.value
      .query("SELECT id, result_until FROM records ORDER BY id")
      .all(),
  ).toEqual([
    { id: 7, result_until: "later" },
    { id: 8, result_until: "now" },
  ]);
  expect(writable.value.query("SELECT id FROM pickup_claims").all()).toEqual([
    { id: 9 },
  ]);
  expect(
    writable.value
      .query("SELECT version, digest FROM db_migrations ORDER BY version")
      .all(),
  ).toEqual(beforeDigests);
  closeDatabase(path);

  // An in-flight older release without equivalentHistories still opens the database.
  const olderKnown = openKnownColumns(
    { path, migrations: [first, branch, main] },
    { records: ["id", "result_until"] },
  );
  expect(olderKnown.ok).toBe(true);
  closeDatabase(path);

  // Forward migration to step 4 works while keeping versions 2..3 intact for in-flight readers.
  const fourth = {
    sql: "CREATE TABLE future_rows (id INTEGER PRIMARY KEY);",
    additive: false,
  };
  const upgraded = openDatabase({
    path,
    migrations: [first, main, branch, fourth],
    equivalentHistories: [{ fromVersion: 2, migrations: [branch, main] }],
  });
  expect(upgraded.ok).toBe(true);
  if (!upgraded.ok) return;
  expect(
    upgraded.value
      .query(
        "SELECT version, digest FROM db_migrations WHERE version <= 3 ORDER BY version",
      )
      .all(),
  ).toEqual(beforeDigests);
  closeDatabase(path);

  // Both the older release and the 3-step equivalent release open at version 4 via openKnownColumns.
  expect(
    openKnownColumns(
      { path, migrations: [first, branch, main] },
      { records: ["id", "result_until"] },
    ).ok,
  ).toBe(true);
  closeDatabase(path);
  expect(openKnownColumns(spec, { records: ["id", "result_until"] }).ok).toBe(
    true,
  );
  closeDatabase(path);

  // Dropping a table required by the equivalent range refuses even when version > spec.migrations.length.
  const raw = new Database(path);
  raw.run("DROP TABLE pickup_claims");
  raw.close();
  expect(
    openKnownColumns(spec, { records: ["id", "result_until"] }),
  ).toMatchObject({
    ok: false,
    failure: { code: "newer-schema" },
  });
});

test("refuses partial or structurally drifted equivalent histories without mutating the file", () => {
  const partialPath = join(root, "equivalent-partial.sqlite");
  const partialSeed = openDatabase({
    path: partialPath,
    migrations: [first, branch],
  });
  expect(partialSeed.ok).toBe(true);
  if (!partialSeed.ok) return;
  partialSeed.value.run("PRAGMA wal_checkpoint(TRUNCATE)");
  closeDatabase(partialPath);
  const partialSpec = {
    path: partialPath,
    migrations: [first, main, branch],
    equivalentHistories: [{ fromVersion: 2, migrations: [branch, main] }],
  };
  expect(openReadOnly(partialSpec)).toMatchObject({
    ok: false,
    failure: { code: "migration-history" },
  });
  expect(openDatabase(partialSpec)).toMatchObject({
    ok: false,
    failure: { code: "migration-history" },
  });

  const driftedPath = join(root, "equivalent-drifted.sqlite");
  const driftedSeed = openDatabase({
    path: driftedPath,
    migrations: [first, branch, main],
  });
  expect(driftedSeed.ok).toBe(true);
  if (!driftedSeed.ok) return;
  driftedSeed.value.run("DROP TABLE pickup_claims");
  driftedSeed.value.run("PRAGMA wal_checkpoint(TRUNCATE)");
  closeDatabase(driftedPath);
  const beforeDrifted = readFileSync(driftedPath);
  const driftedSpec = {
    path: driftedPath,
    migrations: [first, main, branch],
    equivalentHistories: [{ fromVersion: 2, migrations: [branch, main] }],
  };
  expect(openReadOnly(driftedSpec)).toMatchObject({
    ok: false,
    failure: { code: "migration-history" },
  });
  expect(openDatabase(driftedSpec)).toMatchObject({
    ok: false,
    failure: { code: "migration-history" },
  });
  expect(readFileSync(driftedPath).equals(beforeDrifted)).toBe(true);
});
