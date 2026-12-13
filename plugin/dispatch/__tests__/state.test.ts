/**
 * The state database through real ticks: the first tick on a machine
 * creates it at the plugin's schema version, a database a newer plugin
 * wrote is refused with its version named, a read command from a newer copy
 * leaves an older database at its version, and a tick killed between a
 * launch record's end and its outcome row leaves, after the next tick,
 * exactly one row: the two are one transaction. A record only a person can
 * settle is removed with `jig dispatch clear`.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { processTable } from "../../shared/process-table.ts";
import { PICKUP_SUCCESSORS } from "../lib/launch-conditional-result.ts";
import { readRecord } from "../lib/launches.ts";
import {
  LAUNCH_IDENTITY_SCHEMA,
  PICKUP_SUCCESSOR_SCHEMA,
} from "../lib/pickup-successor-schema.ts";
import { bootId } from "../../shared/liveness.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import { readRows } from "../lib/log.ts";
import {
  closeDatabase,
  minimumReader,
  openDatabase,
  openKnownColumns,
  openReader,
} from "../../shared/records/db.ts";
import {
  closeStateDb,
  EQUIVALENT_HISTORIES,
  MIGRATIONS,
  readOnlyStateDb,
  SCHEMA_VERSION,
  stateDb,
  statePath,
} from "../lib/state.ts";
import { SLUG, type World, world } from "./fixtures.ts";
import {
  claimed,
  dispatchState,
  earlierRecord,
  recordIds,
  waitFor,
} from "./launch-fixtures.ts";

const JIG = resolve(import.meta.dir, "../../jig.ts");
const BUNFIG = resolve(import.meta.dir, "../bunfig.toml");
const CONFIG = `issue_tracker:\n  adapter: github\n  github:\n    repository: ${SLUG}\n`;
const RECORD = "20261101T080000Z-eeeeeeee";
/** Relative to now, so the record stays inside the retention window the dispatcher reads. */
const RECORD_CREATED = isoFromMs(currentMs() - 3_600_000);

let current: World | null = null;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
  current?.close();
  current = null;
});

function fixture(): World {
  const w = world();
  current = w;
  w.setConfig(CONFIG);
  return w;
}

/** A connection of the test's own, outside the plugin's cache. */
function connect(w: World): Database {
  const db = new Database(statePath(dispatchState(w)));
  cleanups.push(() => db.close());
  return db;
}

describe("the state database", () => {
  it("is created by the first tick on a machine, at the plugin's schema version", async () => {
    const w = fixture();
    expect(existsSync(statePath(dispatchState(w)))).toBe(false);
    expectSpawnExit(await w.dispatch(["--repo", w.repo, "--json"]), 0);
    const db = connect(w);
    expect(db.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(db.query("PRAGMA journal_mode").get()).toEqual({
      journal_mode: "wal",
    });
    const plan = db
      .query<{ detail: string }, Record<string, string | number>>(
        `EXPLAIN QUERY PLAN ${PICKUP_SUCCESSORS}`,
      )
      .all({ $repo: SLUG, $item: "#1", $at: "", $ordinal: 0 })
      .map(({ detail }) => detail)
      .join("\n");
    expect(plan).toContain("USING INDEX launches_pickup_successors");
    expect(plan).toContain("SEARCH member USING");
    expect(plan).toContain("USING INDEX launches_unreadable_pickups");
    expect(plan).toContain("USING INDEX launches_moved_pickups");
    expect(plan).not.toMatch(/SCAN (launches|member)/);
    const tables = (
      db
        .query("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((t) => t.name);
    expect(tables).toEqual(
      expect.arrayContaining([
        "launches",
        "thread_samples",
        "waiting_episodes",
        "notices",
        "nudges",
        "followup_outcomes",
        "idle",
        "log",
      ]),
    );
  });

  it("backfills readable batch members from an older database with damaged pickup records", () => {
    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    const upgrade = MIGRATIONS.findIndex(
      ({ sql }) => sql === PICKUP_SUCCESSOR_SCHEMA,
    );
    expect(upgrade).toBeGreaterThan(0);
    for (const migration of MIGRATIONS.slice(0, upgrade))
      db.exec(migration.sql);
    const insert = db.query(
      "INSERT INTO launches (id, repo, action, item, created_at, record) VALUES (?, ?, 'pickup', '#1', ?, ?)",
    );
    insert.run("damaged", SLUG, "2026-11-01", "{");
    insert.run(
      "batch",
      SLUG,
      "2026-11-01",
      JSON.stringify({ batchItems: ["damaged", { key: "#2" }] }),
    );

    db.exec(PICKUP_SUCCESSOR_SCHEMA);
    expect(
      db.query("SELECT item, launch FROM pickup_batch_members").all(),
    ).toEqual([{ item: "#2", launch: "batch" }]);
    const candidates = db.query(PICKUP_SUCCESSORS).all({
      $repo: SLUG,
      $item: "#9",
      $at: "2026-10-31",
      $ordinal: 0,
    });
    expect(candidates.map((row) => (row as { id: string }).id).sort()).toEqual([
      "batch",
      "damaged",
    ]);
  });

  it("lists pickups no writer verified as launch records as successor candidates, and not verified ones", () => {
    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    for (const migration of MIGRATIONS) db.exec(migration.sql);
    const insert = db.query(
      "INSERT INTO launches (id, repo, action, item, created_at, record, record_reads) VALUES (?, ?, 'pickup', '#1', ?, ?, ?)",
    );
    insert.run("empty", SLUG, "2026-11-01", "{}", 0);
    insert.run("version-2", SLUG, "2026-11-01", '{"version":2}', 0);
    insert.run("verified", SLUG, "2026-11-01", "{}", 1);
    const ids = db
      .query(PICKUP_SUCCESSORS)
      .all({ $repo: SLUG, $item: "#9", $at: "2026-10-31", $ordinal: 0 })
      .map((row) => (row as { id: string }).id)
      .sort();
    expect(ids).toEqual(["empty", "version-2"]);
  });

  it("rebuilds a pickup's batch membership and clears its marker when the stored record changes", () => {
    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    for (const migration of MIGRATIONS) db.exec(migration.sql);
    db.query(
      "INSERT INTO launches (id, repo, action, item, created_at, record, record_reads) VALUES ('b', ?, 'pickup', '#1', '2026-11-01', ?, 1)",
    ).run(SLUG, JSON.stringify({ batchItems: [{ key: "#2" }] }));
    db.query("UPDATE launches SET record = ? WHERE id = 'b'").run(
      JSON.stringify({ batchItems: [{ key: "#3" }] }),
    );
    expect(
      db.query("SELECT item, launch FROM pickup_batch_members").all(),
    ).toEqual([{ item: "#3", launch: "b" }]);
    expect(db.query("SELECT record_reads FROM launches").get()).toEqual({
      record_reads: 0,
    });
  });

  it("clears a pickup's marker on an indexed identity edit, so the successor lookup keeps it", () => {
    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    for (const migration of MIGRATIONS) db.exec(migration.sql);
    const insert = db.query(
      "INSERT INTO launches (id, repo, action, item, created_at, record, record_reads) VALUES (?, ?, 'pickup', ?, ?, '{}', 1)",
    );
    insert.run("later", SLUG, "#1", "2026-11-01");
    // A newer pickup's indexed item is edited to one its record never named.
    db.query("UPDATE launches SET item = '#2' WHERE id = 'later'").run();
    expect(
      db.query("SELECT record_reads FROM launches WHERE id = 'later'").get(),
    ).toEqual({ record_reads: 0 });
    const candidates = db
      .query(PICKUP_SUCCESSORS)
      .all({ $repo: SLUG, $item: "#1", $at: "2026-10-31", $ordinal: 0 })
      .map((row) => (row as { id: string }).id);
    expect(candidates).toEqual(["later"]);
    // An indexed creation time moved earlier still leaves the row a candidate,
    // while an old pickup whose index and record agree stays out of the lookup.
    insert.run("earlier", SLUG, "#1", "2025-11-01");
    insert.run("consistent", SLUG, "#1", "2025-11-01");
    db.query(
      "UPDATE launches SET created_at = '2025-01-01' WHERE id = 'earlier'",
    ).run();
    db.query(
      "UPDATE launches SET record = json_set(record, '$.createdAt', '2026-11-01') WHERE id = 'earlier'",
    ).run();
    db.query(
      "UPDATE launches SET created_at = '2025-01-01' WHERE id = 'consistent'",
    ).run();
    const byTime = db
      .query(PICKUP_SUCCESSORS)
      .all({ $repo: SLUG, $item: "#9", $at: "2026-10-31", $ordinal: 0 })
      .map((row) => (row as { id: string }).id)
      .sort();
    expect(byTime).toEqual(["earlier", "later"]);
  });

  it("clears markers an upgrade finds on records that disagree with their indexed identity", () => {
    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    const upgrade = MIGRATIONS.findIndex(
      ({ sql }) => sql === LAUNCH_IDENTITY_SCHEMA,
    );
    expect(upgrade).toBeGreaterThan(0);
    for (const migration of MIGRATIONS.slice(0, upgrade))
      db.exec(migration.sql);
    const insert = db.query(
      "INSERT INTO launches (id, repo, action, item, created_at, record, record_reads) VALUES (?, ?, 'pickup', ?, '2026-11-01', ?, 1)",
    );
    const record = (id: string) =>
      JSON.stringify({
        id,
        repo: SLUG,
        action: "pickup",
        item: "#1",
        createdAt: "2026-11-01",
      });
    insert.run("agrees", SLUG, "#1", record("agrees"));
    insert.run("edited", SLUG, "#2", record("edited"));

    db.exec(LAUNCH_IDENTITY_SCHEMA);
    expect(
      db.query("SELECT id, record_reads FROM launches ORDER BY id").all(),
    ).toEqual([
      { id: "agrees", record_reads: 1 },
      { id: "edited", record_reads: 0 },
    ]);
  });

  it.each(["repo", "action"])(
    "keeps a later pickup in the successor lookup when its indexed %s is edited",
    (column) => {
      const db = new Database(":memory:");
      cleanups.push(() => db.close());
      for (const migration of MIGRATIONS) db.exec(migration.sql);
      db.query(
        "INSERT INTO launches (id, repo, action, item, created_at, record, record_reads) VALUES ('later', ?, 'pickup', '#1', '2026-11-01', ?, 1)",
      ).run(SLUG, JSON.stringify({ repo: SLUG, action: "pickup" }));
      db.query(
        `UPDATE launches SET ${column} = 'edited' WHERE id = 'later'`,
      ).run();
      const candidates = db
        .query(PICKUP_SUCCESSORS)
        .all({ $repo: SLUG, $item: "#1", $at: "2026-10-31", $ordinal: 0 })
        .map((row) => (row as { id: string }).id);
      expect(candidates).toEqual(["later"]);
    },
  );

  it("is refused, with its version named, when a newer plugin wrote it", async () => {
    const w = fixture();
    expectSpawnExit(await w.dispatch(["--repo", w.repo, "--json"]), 0);
    const newer = SCHEMA_VERSION + 1;
    connect(w).run(`PRAGMA user_version = ${newer}`);
    for (const args of [["--repo", w.repo, "--json"], ["log"]]) {
      const refused = await w.dispatch(args);
      expectSpawnExit(refused, 2);
      expect(refused.stderr).toContain(
        `state schema version ${newer}, which a newer plugin wrote`,
      );
    }
    expect(connect(w).query("PRAGMA user_version").get()).toEqual({
      user_version: newer,
    });
  });

  it("is left at its version by a read command from a newer copy, so the older copy's tick still opens it", async () => {
    const w = fixture();
    const path = statePath(dispatchState(w));
    mkdirSync(dirname(path), { recursive: true });
    const breaking = MIGRATIONS.findLastIndex((step) => !step.additive);
    const older = { path, migrations: MIGRATIONS.slice(0, breaking) };
    const created = openDatabase(older);
    expect(created.ok).toBe(true);
    closeDatabase(path);
    const before = connect(w)
      .query("SELECT version, min_reader FROM db_meta WHERE id = 1")
      .get();
    expect(before).toEqual({
      version: breaking,
      min_reader: minimumReader(MIGRATIONS, breaking),
    });
    expectSpawnExit(await w.dispatch(["log"]), 0, "jig dispatch log");
    const after = connect(w);
    expect(after.query("PRAGMA user_version").get()).toEqual({
      user_version: breaking,
    });
    expect(
      after.query("SELECT version, min_reader FROM db_meta WHERE id = 1").get(),
    ).toEqual(before);
    const reopened = openDatabase(older);
    expect(reopened.ok).toBe(true);
    closeDatabase(path);
  });

  it("upgrades a v0.378.2 (migration 62) database with account_rotation_cursors forward cleanly", () => {
    const released62 = {
      additive: true,
      sql: `CREATE TABLE account_rotation_cursors (
      repo TEXT NOT NULL,
      stage TEXT NOT NULL,
      account TEXT NOT NULL,
      created_at TEXT NOT NULL,
      record_id TEXT NOT NULL,
      PRIMARY KEY (repo, stage)
    );`,
    } as const;
    const expectedDigest =
      "cd7daaf79f5197b827047a9008996ec44b6dc98f8e9254547a8c11a9dd35b133";
    const digestOf = (step: { sql: string; additive: boolean }) =>
      createHash("sha256")
        .update(JSON.stringify([step.sql, step.additive]))
        .digest("hex");

    expect(digestOf(released62)).toBe(expectedDigest);

    const w = fixture();
    const path = statePath(dispatchState(w));
    mkdirSync(dirname(path), { recursive: true });
    cleanups.push(() => closeDatabase(path));

    const legacy = openDatabase({
      path,
      migrations: [...MIGRATIONS.slice(0, 61), released62],
    });
    expect(legacy).toMatchObject({ ok: true });
    if (!legacy.ok) return;
    legacy.value
      .query(
        "INSERT INTO account_rotation_cursors (repo, stage, account, created_at, record_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run(SLUG, "pickup", "acct-a", "2026-12-01T00:00:00.000Z", "rec-1");
    legacy.value
      .query("INSERT INTO pickup_reads (key, value) VALUES (?, ?)")
      .run("versioned:k", "1");
    legacy.value
      .query(
        "INSERT INTO steward_runs (id, repo, hash, at_ms, digest, submitted) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("run-1", SLUG, "h", 1_000, "{}", 0);
    expect(
      legacy.value
        .query("SELECT digest FROM db_migrations WHERE version = 62")
        .get(),
    ).toEqual({ digest: expectedDigest });
    closeDatabase(path);

    const upgraded = openDatabase({ path, migrations: MIGRATIONS });
    expect(upgraded).toMatchObject({ ok: true });
    if (!upgraded.ok) return;
    expect(MIGRATIONS[61]).toBeDefined();
    expect(digestOf(MIGRATIONS[61] as (typeof MIGRATIONS)[number])).toBe(
      expectedDigest,
    );
    expect(upgraded.value.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(
      upgraded.value
        .query("SELECT digest FROM db_migrations WHERE version = 62")
        .get(),
    ).toEqual({ digest: expectedDigest });
    expect(
      upgraded.value
        .query(
          "SELECT repo, stage, account, created_at, record_id FROM account_rotation_cursors",
        )
        .all(),
    ).toEqual([
      {
        repo: SLUG,
        stage: "pickup",
        account: "acct-a",
        created_at: "2026-12-01T00:00:00.000Z",
        record_id: "rec-1",
      },
    ]);
    const stewardColumns = (
      upgraded.value
        .query("SELECT name FROM pragma_table_info('steward_runs')")
        .all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(stewardColumns).toEqual(
      expect.arrayContaining([
        "digest_sha256",
        "digest_bytes",
        "trimmed_at_ms",
      ]),
    );
    const pickupRead = upgraded.value
      .query("SELECT key, used_at_ms FROM pickup_reads WHERE key = ?")
      .get("versioned:k") as { key: string; used_at_ms: number | null } | null;
    expect(pickupRead?.used_at_ms).toBeGreaterThan(0);
    expect(
      upgraded.value
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'pickup_reads_used_at_ms'",
        )
        .get(),
    ).toEqual({ name: "pickup_reads_used_at_ms" });
    closeDatabase(path);
  });

  it("accepts a v0.379.0-v0.380.0 (version 64) database while preserving db_migrations for in-flight processes and future upgrades", () => {
    const v379Migrations = [
      ...MIGRATIONS.slice(0, 61),
      MIGRATIONS[62] as (typeof MIGRATIONS)[number],
      MIGRATIONS[63] as (typeof MIGRATIONS)[number],
      MIGRATIONS[61] as (typeof MIGRATIONS)[number],
    ];
    const digestOf = (step: { sql: string; additive: boolean }) =>
      createHash("sha256")
        .update(JSON.stringify([step.sql, step.additive]))
        .digest("hex");
    const v379Tail = [62, 63, 64].map((version) => ({
      version,
      digest: digestOf(
        v379Migrations[version - 1] as (typeof MIGRATIONS)[number],
      ),
    }));
    // The steps this build adds past the v0.379.0 history, which an owner open appends.
    const addedTail = MIGRATIONS.slice(v379Migrations.length).map(
      (step, index) => ({
        version: v379Migrations.length + index + 1,
        digest: digestOf(step),
      }),
    );

    // A reader migrates only across additive steps, so a tail with a non-additive step is left to the owner.
    const readerAdded = MIGRATIONS.slice(v379Migrations.length).every(
      (step) => step.additive,
    )
      ? addedTail
      : [];

    const w = fixture();
    const state = dispatchState(w);
    const path = statePath(state);
    mkdirSync(dirname(path), { recursive: true });
    cleanups.push(() => closeStateDb(state));

    const created = openDatabase({ path, migrations: v379Migrations });
    expect(created).toMatchObject({ ok: true });
    if (!created.ok) return;
    created.value
      .query(
        "INSERT INTO account_rotation_cursors (repo, stage, account, created_at, record_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run(SLUG, "pickup", "acct-b", "2026-12-07T00:00:00.000Z", "rec-2");
    created.value
      .query(
        "INSERT INTO pickup_reads (key, value, used_at_ms) VALUES (?, ?, ?)",
      )
      .run("versioned:k", "1", 123_456);
    created.value
      .query(
        "INSERT INTO steward_runs (id, repo, hash, at_ms, digest, submitted, digest_sha256, digest_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("run-2", SLUG, "h", 2_000, "{}", 1, "abc", 2);
    created.value
      .query(
        "INSERT INTO launches (id, repo, action, created_at, record) VALUES (?, ?, 'drive', ?, '{}')",
      )
      .run("launch-1", SLUG, "2026-12-07T00:00:00.000Z");
    created.value.run("PRAGMA wal_checkpoint(TRUNCATE)");
    closeDatabase(path);

    const beforeBytes = readFileSync(path);

    // Read-only open accepts the verified v0.379.0 history without mutating the file.
    const ro = readOnlyStateDb(state);
    expect(ro).toMatchObject({ ok: true });
    if (!ro.ok || ro.value === null) return;
    // The file is at its own version, one additive step behind this build.
    expect(ro.value.version).toBe(v379Migrations.length);
    expect(ro.value.behind).toBe(SCHEMA_VERSION > v379Migrations.length);
    expect(
      ro.value.db
        .query(
          "SELECT version, digest FROM db_migrations WHERE version >= 62 ORDER BY version",
        )
        .all(),
    ).toEqual(v379Tail);
    ro.value.db.close();
    expect(readFileSync(path).equals(beforeBytes)).toBe(true);

    // Reader, known-columns, and writable opens accept the database and preserve rows 62..64.
    const spec = {
      path,
      migrations: MIGRATIONS,
      equivalentHistories: EQUIVALENT_HISTORIES,
    };
    const readerDb = openReader(spec);
    expect(readerDb).toMatchObject({ ok: true });
    if (!readerDb.ok) return;
    expect(
      readerDb.value
        .query(
          "SELECT version, digest FROM db_migrations WHERE version >= 62 ORDER BY version",
        )
        .all(),
    ).toEqual([...v379Tail, ...readerAdded]);
    closeDatabase(path);

    const known = openKnownColumns(spec, {
      launches: ["id", "exit"],
      account_rotation_cursors: ["repo", "stage"],
    });
    expect(known).toMatchObject({ ok: true });
    if (!known.ok) return;
    closeDatabase(path);

    const db = stateDb(state);
    db.query("UPDATE pickup_reads SET value = ? WHERE key = ?").run(
      "2",
      "versioned:k",
    );
    expect(db.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(
      db
        .query(
          "SELECT version, digest FROM db_migrations WHERE version >= 62 ORDER BY version",
        )
        .all(),
    ).toEqual([...v379Tail, ...addedTail]);
    expect(
      db
        .query(
          "SELECT repo, stage, account, created_at, record_id FROM account_rotation_cursors",
        )
        .all(),
    ).toEqual([
      {
        repo: SLUG,
        stage: "pickup",
        account: "acct-b",
        created_at: "2026-12-07T00:00:00.000Z",
        record_id: "rec-2",
      },
    ]);
    closeStateDb(state);

    // An in-flight v0.379.0 process still opens and records a stage exit via openKnownColumns.
    const legacyWrapper = openKnownColumns(
      { path, migrations: v379Migrations },
      { launches: ["id", "exit"] },
    );
    expect(legacyWrapper).toMatchObject({ ok: true });
    if (!legacyWrapper.ok) return;
    legacyWrapper.value
      .query("UPDATE launches SET exit = ? WHERE id = ?")
      .run('{"code":0}', "launch-1");
    closeDatabase(path);

    // Forward migration to a future non-additive step preserves 62..64 and keeps both
    // in-flight v0.379.0 and current-release wrappers compatible via openKnownColumns.
    const nextStep = {
      additive: false,
      sql: "CREATE TABLE future_step (id INTEGER PRIMARY KEY);",
    } as const;
    const futureSpec = {
      path,
      migrations: [...MIGRATIONS, nextStep],
      equivalentHistories: EQUIVALENT_HISTORIES,
    };
    const migratedNext = openDatabase(futureSpec);
    expect(migratedNext).toMatchObject({ ok: true });
    if (!migratedNext.ok) return;
    expect(migratedNext.value.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION + 1,
    });
    expect(
      migratedNext.value
        .query(
          "SELECT version, digest FROM db_migrations WHERE version >= 62 ORDER BY version",
        )
        .all(),
    ).toEqual([
      ...v379Tail,
      ...addedTail,
      { version: SCHEMA_VERSION + 1, digest: digestOf(nextStep) },
    ]);
    closeDatabase(path);

    const v379AfterNext = openKnownColumns(
      { path, migrations: v379Migrations },
      { launches: ["id", "exit"] },
    );
    expect(v379AfterNext).toMatchObject({ ok: true });
    closeDatabase(path);

    const currentAfterNext = openKnownColumns(spec, {
      launches: ["id", "exit"],
    });
    expect(currentAfterNext).toMatchObject({ ok: true });
    closeDatabase(path);
  });

  it("still refuses partial, tampered, or structurally incomplete v0.379.0 histories", () => {
    const v379Migrations = [
      ...MIGRATIONS.slice(0, 61),
      MIGRATIONS[62] as (typeof MIGRATIONS)[number],
      MIGRATIONS[63] as (typeof MIGRATIONS)[number],
      MIGRATIONS[61] as (typeof MIGRATIONS)[number],
    ];
    const cases: Array<{
      name: string;
      steps: readonly (typeof MIGRATIONS)[number][];
      corrupt?: (db: Database) => void;
    }> = [
      { name: "partial at 62", steps: v379Migrations.slice(0, 62) },
      { name: "partial at 63", steps: v379Migrations.slice(0, 63) },
      {
        name: "missing cursor table",
        steps: v379Migrations,
        corrupt: (db) => db.run("DROP TABLE account_rotation_cursors"),
      },
      {
        name: "missing retention index",
        steps: v379Migrations,
        corrupt: (db) => db.run("DROP INDEX pickup_reads_used_at_ms"),
      },
      {
        name: "unknown digest at 62",
        steps: v379Migrations,
        corrupt: (db) =>
          db.run("UPDATE db_migrations SET digest = '0000' WHERE version = 62"),
      },
    ];

    for (const entry of cases) {
      const w = fixture();
      const state = dispatchState(w);
      const path = statePath(state);
      mkdirSync(dirname(path), { recursive: true });
      cleanups.push(() => closeStateDb(state));

      const seeded = openDatabase({ path, migrations: entry.steps });
      expect(seeded, entry.name).toMatchObject({ ok: true });
      if (!seeded.ok) continue;
      entry.corrupt?.(seeded.value);
      seeded.value.run("PRAGMA wal_checkpoint(TRUNCATE)");
      closeDatabase(path);

      const beforeBytes = readFileSync(path);
      const spec = {
        path,
        migrations: MIGRATIONS,
        equivalentHistories: EQUIVALENT_HISTORIES,
      };
      for (const result of [
        readOnlyStateDb(state),
        openReader(spec),
        openKnownColumns(spec, { launches: ["id"] }),
        openDatabase(spec),
      ]) {
        expect(result, entry.name).toMatchObject({
          ok: false,
          failure: { code: "migration-history" },
        });
      }
      expect(readFileSync(path).equals(beforeBytes), entry.name).toBe(true);
    }
  });
});

/** Whether another connection holds the write lock: a write transaction cannot begin. */
function writeLocked(db: Database): boolean {
  try {
    db.run("BEGIN IMMEDIATE");
    db.run("ROLLBACK");
    return false;
  } catch (error) {
    if (/locked|busy/i.test(String(error))) return true;
    throw error;
  }
}

describe("a tick killed between a launch record's end and its outcome row", () => {
  it("leaves, after the next tick, exactly one row", async () => {
    const w = fixture();
    const state = dispatchState(w);
    // A drive this machine launched, which ended with exit 0 and has no row yet.
    earlierRecord(w, {
      id: RECORD,
      account: "a",
      createdAt: RECORD_CREATED,
    });
    claimed(
      w,
      RECORD,
      {
        hostId: "",
        host: "elsewhere",
        bootId: "",
        pid: 1,
        start: "",
        claimedAt: isoFromMs(parseMs(RECORD_CREATED) + 1000),
      },
      0,
      isoFromMs(parseMs(RECORD_CREATED) + 60_000),
    );
    // The row's write never finishes: the tick is inside it when it is killed.
    const db = connect(w);
    db.run("PRAGMA busy_timeout = 0");
    db.run("CREATE TABLE stall (x INTEGER)");
    db.run("INSERT INTO stall VALUES (0)");
    for (let i = 0; i < 13; i++)
      db.run("INSERT INTO stall SELECT x FROM stall");
    db.run(
      "CREATE TRIGGER stall_log BEFORE INSERT ON log BEGIN SELECT count(*) FROM stall a, stall b, stall c; END",
    );

    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        `--config=${BUNFIG}`,
        JIG,
        "dispatch",
        "--repo",
        w.repo,
        "--json",
      ],
      { cwd: w.repo, env: w.env, stdout: "pipe", stderr: "pipe" },
    );
    cleanups.push(() => child.kill("SIGKILL"));
    // Held for a second on end: the tick is stuck writing the row, not passing through a short write.
    let heldSince: number | null = null;
    await waitFor("the tick to stop inside the row's write", () => {
      if (!writeLocked(db)) {
        heldSince = null;
        return false;
      }
      heldSince ??= Date.now();
      return Date.now() - heldSince > 1000;
    });
    // Inside the write, the record's end is not visible on its own.
    const before = db
      .query("SELECT record FROM launches WHERE id = ?")
      .get(RECORD) as { record: string };
    expect(JSON.parse(before.record).endedAt).toBeUndefined();
    child.kill("SIGKILL");
    await child.exited;

    db.run("DROP TRIGGER stall_log");
    db.run("DROP TABLE stall");
    expectSpawnExit(await w.dispatch(["--repo", w.repo, "--json"]), 0);
    const rows = readRows(undefined, undefined, state).filter(
      (r) => r.key === `ended ${RECORD}`,
    );
    expect(rows.map((r) => [r.kind, r.class])).toEqual([
      ["ended", "converged"],
    ]);
    expect(readRecord(RECORD, state)?.endedAt).toBe(rows[0]?.at);
  }, 60_000);
});

describe("jig dispatch clear", () => {
  it("removes a record only a person can settle, and refuses one whose session runs", async () => {
    const w = fixture();
    const unknown = "20261101T090000Z-aaaaaaaa";
    const running = "20261101T090000Z-bbbbbbbb";
    earlierRecord(w, { id: unknown, account: "a" });
    claimed(w, unknown, {
      hostId: "",
      host: "elsewhere",
      bootId: "",
      pid: 1,
      start: "",
      claimedAt: "2026-11-01T09:00:01.000Z",
    });
    earlierRecord(w, { id: running, account: "a" });
    const driver = Bun.spawn(["sleep", "60"]);
    cleanups.push(() => driver.kill());
    const row = (await processTable())?.find((r) => r.pid === driver.pid);
    claimed(w, running, {
      hostId: "",
      host: hostname(),
      bootId: bootId(),
      pid: driver.pid,
      start: row?.start ?? "",
      claimedAt: new Date().toISOString(),
    });

    const cleared = await w.dispatch(["clear", unknown]);
    expectSpawnExit(cleared, 0);
    // Its launch claim was never posted: nothing on the forge to settle.
    expect(JSON.parse(cleared.stdout)).toEqual({
      record: unknown,
      cleared: true,
      state: "unknown",
      claims: {
        stage: "drive",
        pr: 7,
        ended: [],
        released: [],
        unsettled: [],
        unobserved: true,
      },
    });
    const refused = await w.dispatch(["clear", running]);
    expectSpawnExit(refused, 2);
    expect(refused.stderr).toContain("stop its session first");
    expectSpawnExit(await w.dispatch(["clear", unknown]), 2);
    expect(recordIds(w)).toEqual([running]);
  });
});
