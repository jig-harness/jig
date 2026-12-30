// A stopped Hub's database moves to PostgreSQL and back. Every table arrives as
// it was, a copy that isn't the same leaves nothing, and after the move only
// the database whose Hub starts first goes on.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import {
  databaseOf,
  type HubDatabase,
} from "../../packages/hub/src/storage/database.ts";
import { inspectDatabase } from "../../packages/hub/src/storage/origin.ts";
import {
  databaseProof,
  transferDatabase,
} from "../../packages/hub/src/storage/transfer.ts";
import { fixture } from "../design/hub-storage-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

/** What a table's column may hold, the likelier first. Keys that refer to
 * another table's row hold the same text everywhere. */
function candidates(
  column: string,
  type: string,
  definition: string,
  referred: readonly (string | number | null)[] | undefined,
) {
  const own = [
    ...definition.matchAll(
      new RegExp(`\\b${column}(?: IN \\(([^)]*)\\)|=('[^']*'))`, "g"),
    ),
  ].flatMap(([, list, one = ""]) =>
    (list ?? one).split(",").map((item) => item.trim().replaceAll("'", "")),
  );
  if (!own.length && referred?.length) return referred;
  if (type !== "TEXT") return [1, 2, 0, null, ...own.map(Number)];
  if (own.length) return [...own, null];
  return [
    `${column}-\0é𝒳\uFDD0\\u0000`,
    "work",
    "{}",
    `sha256:${"a".repeat(64)}`,
    "a".repeat(64),
    "a".repeat(32),
    '["pull",7]',
    "EUR",
    null,
  ];
}

/** What a row's references must hold: keys of rows that are there. */
function referredCells(db: Database, table: string) {
  const cells = new Map<string, (string | number | null)[]>();
  const references = db
    .query<{ parent: string; own: string; key: string }, [string]>(
      `SELECT f."table" AS parent, f."from" AS own, coalesce(f."to", k.name) AS key
       FROM pragma_foreign_key_list(?) f
       LEFT JOIN pragma_table_info(f."table") k ON f."to" IS NULL AND k.pk = f.seq + 1`,
    )
    .all(table);
  for (const { parent, own, key } of references) {
    const rows = db
      .query<{ cell: string | number | null }, []>(
        `SELECT DISTINCT "${key}" AS cell FROM "${parent}" LIMIT 2`,
      )
      .all();
    if (!rows.length) continue;
    const list = cells.get(own) ?? [];
    for (const { cell } of rows) if (!list.includes(cell)) list.push(cell);
    cells.set(own, list);
  }
  return cells;
}

/** Parent tables referenced twice from the same child table need two rows so
 * self-exclusion checks such as `ask_id <> peer_id` can be satisfied. */
function parentsNeedingTwoRows(
  db: Database,
  tables: readonly { name: string }[],
) {
  const needsTwo = new Set<string>();
  for (const { name } of tables) {
    const pairs = db
      .query<{ id: number; parent: string }, [string]>(
        `SELECT DISTINCT id, "table" AS parent FROM pragma_foreign_key_list(?)`,
      )
      .all(name);
    const seen = new Set<string>();
    for (const { parent } of pairs) {
      if (seen.has(parent)) needsTwo.add(parent);
      seen.add(parent);
    }
  }
  return needsTwo;
}

/** Give every table a row that its checks and references accept. */
function fillEvery(db: Database): readonly string[] {
  const tables = db
    .query<{ name: string; sql: string }, []>(
      "SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite%' AND name<>'head_change' ORDER BY rowid",
    )
    .all();
  const needsTwo = parentsNeedingTwoRows(db, tables);
  let seed = 7;
  const random = (below: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % below;
  };
  return tables.flatMap(({ name, sql }) => {
    const columns = db
      .query<{ name: string; type: string }, [string]>(
        "SELECT name,type FROM pragma_table_info(?)",
      )
      .all(name);
    const referred = referredCells(db, name);
    const choices = columns.map((column) =>
      candidates(column.name, column.type, sql, referred.get(column.name)),
    );
    const insert = db.query(
      `INSERT INTO "${name}" VALUES (${columns.map(() => "?").join(",")})`,
    );
    const target = needsTwo.has(name) ? 2 : 1;
    let count = Number(
      db.query<{ n: number }, []>(`SELECT count(*) AS n FROM "${name}"`).get()
        ?.n ?? 0,
    );
    for (let attempt = 0; attempt < 20_000 && count < target; attempt++)
      try {
        insert.run(
          ...choices.map(
            (own) => own[random(1 + (attempt % own.length))] ?? null,
          ),
        );
        count++;
      } catch {
        // Another choice may pass its checks.
      }
    return count >= target ? [] : [name];
  });
}

/** A database whose next page of rows arrives otherwise. */
const wrapped = (
  database: HubDatabase,
  change: (db: Queries) => Queries["run"],
): HubDatabase => ({
  ...database,
  fill: (write) =>
    database.fill((db, numbers) =>
      write({ all: db.all.bind(db), run: change(db) }, numbers),
    ),
});

test.skipIf(!address)(
  "every table goes to PostgreSQL and back as it was, and a copy that differs leaves nothing",
  async () => {
    using f = fixture();
    using other = fixture();
    await using database = await disposableDatabase(
      address ?? "",
      "storage",
      [],
      "C",
    );
    const file = databaseOf(f.config);
    const server = databaseOf({
      ...f.config,
      databasePath: join(f.dir, "state"),
      postgres: { url: database.url.href },
    });
    const back = databaseOf(other.config);
    await server.provision();

    {
      using db = new Database(f.config.databasePath);
      db.run("PRAGMA foreign_keys=ON");
      expect(fillEvery(db)).toEqual([]);
      // A Hub that ran has moved its log into the main file before.
      db.run(
        "UPDATE database_origin SET fence=2,commits=2,folded_fence=2,folded_commits=1",
      );
      // The schema makes the row of `head_change` from this read.
      db.run(
        `INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
          VALUES ('work','forge','read',1,'pull',1,'complete',?)`,
        [
          JSON.stringify({
            trust: "trusted",
            observation: { headSha: "a".repeat(40), state: "open" },
          }),
        ],
      );
      // More rows than one page, and numbers with a gap that came in an order
      // which no key has.
      db.run("BEGIN");
      for (let at = 1; at <= 450; at++)
        db.run(
          "INSERT INTO event_record(rowid,p,family,entity,revision,binding,occurred_ms,body) VALUES (?,'work','many',?,1,'b',1,'{}')",
          [10_000 - 3 * at, `entity-${(at * 7) % 450}-${at % 50 ? "" : "\0"}`],
        );
      // The engines sort these two the other way round.
      for (const [at, entity] of ["sorted-\0", "sorted-a"].entries())
        db.run(
          "INSERT INTO event_record(rowid,p,family,entity,revision,binding,occurred_ms,body) VALUES (?,'work','many',?,1,'b',1,'{}')",
          [100 + at, entity],
        );
      // Reads whose keys sort otherwise than their times: heads a, a, b, a, a.
      for (const [at, id, head] of [
        [1, "1", "a"],
        [2, "3", "a"],
        [3, "5", "b"],
        [4, "2", "a"],
        [5, "4", "a"],
      ] as const)
        db.run(
          `INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
            VALUES ('work','forge',?,1,'late',?,'complete',?)`,
          [
            `late-${id}`,
            at,
            JSON.stringify({
              trust: "trusted",
              observation: { headSha: head.repeat(40), state: "open" },
            }),
          ],
        );
      db.run("COMMIT");
    }
    const before = await file.read(databaseProof);
    expect(before.every(({ rows }) => rows > 0)).toBe(true);

    let pages = 0;
    const cut = wrapped(server, (db) => (query) => {
      if (++pages > 20) throw new Error("cut off");
      return db.run(query);
    });
    await expect(transferDatabase(file, cut)).rejects.toThrow("cut off");
    expect(await server.isUnused()).toBe(true);
    const altering = wrapped(server, (db) => (query) => {
      const done = db.run(query);
      db.run(
        "UPDATE event_record SET occurred_ms=2 WHERE family='many' AND rowid=9997",
      );
      return done;
    });
    await expect(transferDatabase(file, altering)).rejects.toThrow(
      "event_record did not arrive as it was",
    );
    expect(await server.isUnused()).toBe(true);

    expect(await transferDatabase(file, server)).toEqual(before);
    expect(await server.read(databaseProof)).toEqual(before);
    await expect(transferDatabase(file, server)).rejects.toThrow(
      "rows of its own",
    );
    // The next row gets the next number.
    const [next] = await database.owner`INSERT INTO event_record
      VALUES ('work','next','e',1,'b',1,'{}') RETURNING rowid::int AS number`;
    expect(next.number).toBe(9_998);
    await database.owner`DELETE FROM event_record WHERE family='next'`;

    {
      using reader = new Database(other.config.databasePath);
      reader.run("PRAGMA journal_mode=WAL");
      reader.run("BEGIN");
      reader.query("SELECT count(*) FROM event_record").get();
      await expect(transferDatabase(server, back)).rejects.toThrow("locked");
      reader.run("ROLLBACK");
      expect(reader.query("SELECT 1 FROM event_record").get()).toBeNull();
    }
    expect(await transferDatabase(server, back)).toEqual(before);
    expect(inspectDatabase(other.config.databasePath)).toMatchObject({
      progress: { fence: 2, commits: 2 },
      foreignLog: false,
    });
    const rows = (path: string) => {
      using db = new Database(path, { readonly: true });
      return before.map(({ table }) =>
        db
          .query(`SELECT * FROM "${table}"`)
          .values()
          .map((row) => JSON.stringify(row))
          .sort(),
      );
    };
    expect(rows(other.config.databasePath)).toEqual(
      rows(f.config.databasePath),
    );
  },
  60_000,
);

test.skipIf(!address)(
  "a stopped Hub goes on in PostgreSQL and back in a file, and the database it left stays shut",
  async () => {
    await withProgram(async ({ config, run, serve }) => {
      await using database = await disposableDatabase(
        address ?? "",
        "storage",
        [],
        "C",
      );
      const { databasePath } = config;
      const directory = join(databasePath, "..");
      const databaseUrlFile = join(directory, "database");
      writeFileSync(databaseUrlFile, database.url.href, { mode: 0o600 });
      mkdirSync(join(directory, "log"), { mode: 0o700 });
      const inFile = {
        recoveryUrlFile: undefined,
        recoveryOperatorUrlFile: undefined,
        recoveryLogPath: join(directory, "log", "log.sqlite"),
      };
      const onServer = {
        ...inFile,
        databasePath: undefined,
        databaseUrlFile,
        statePath: databasePath,
      };
      const again = {
        ...inFile,
        databasePath: join(directory, "again.sqlite"),
      };
      const answers = async ({ feed }: { feed: string }) => {
        const reply = await sendRequest(new URL(feed), {
          path: "/ready",
          method: "GET",
        });
        expect(reply.status).toBe(200);
      };
      /** The configuration that these fields give, in a file of its own. */
      const target = (name: string, overrides: object) => {
        const path = join(directory, name);
        run("provision", overrides);
        writeFileSync(path, readFileSync(join(directory, "config.json")));
        return path;
      };

      run("provision", inFile);
      const server = target("server.json", onServer);
      run("transfer", inFile, "hub-not-stopped", [server]);
      await serve(answers, { overrides: inFile, crash: true });
      run("transfer", inFile, "hub-not-stopped", [server]);
      await serve(answers, { overrides: inFile });
      run("transfer", inFile, "invalid-configuration");
      run("transfer", onServer, "two databases", [server]);
      run("transfer", inFile, "the same copy", [
        target("copied.json", {
          ...onServer,
          recoveryCopyPath: join(directory, "log", "copy.sqlite"),
        }),
      ]);
      const moved = run("transfer", inFile, undefined, [server]);
      const line = moved
        .split("\n")
        .find((text) => text.includes("transferred"));
      assert(line, "expected the proof");
      expect(JSON.parse(line).transferred).toContainEqual({
        table: "instance_root",
        rows: 1,
        digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      run("transfer", inFile, "database-in-use", [server]);

      await serve(answers, { overrides: onServer });
      run("start", inFile, "restore-required");
      run("transfer", inFile, "restore-required", [
        target("again.json", again),
      ]);
      run("transfer", onServer, undefined, [join(directory, "again.json")]);
      await serve(answers, { overrides: again });
      run("start", onServer, "restore-required");
    });
  },
  120_000,
);
