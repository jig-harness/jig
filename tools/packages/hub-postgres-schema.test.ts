// The Hub's schema on PostgreSQL, held to the SQLite one. The first tests need
// no database and fail as soon as a SQLite step has no PostgreSQL side.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { SQL } from "bun";
import {
  migratePostgresHub,
  postgresSteps,
  requirePostgresHub,
} from "../../packages/hub/src/storage/postgres/schema.ts";
import {
  migrateHub,
  migrations,
} from "../../packages/hub/src/storage/schema.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

/** By name: PostgreSQL has the column of the row's number between them. */
const trimmedColumns =
  "p,source,event_id,revision,kind,boundary,digest,counted_ms,disputed,lineage";

test("every SQLite schema step has a PostgreSQL side", () => {
  const steps = postgresSteps();
  expect(steps).toHaveLength(HUB_SCHEMA_VERSION);
  expect(migrations).toHaveLength(HUB_SCHEMA_VERSION);
  for (const step of steps)
    expect(step).not.toMatch(/json_valid|json_extract|RAISE\(|\bINTEGER\b/);
});

interface Table {
  columns: string[];
  primaryKey: string[];
  unique: string[];
  foreignKeys: string[];
  indexes: string[];
  checks: number;
}
type Tables = Record<string, Table>;

/** An index as both engines would write it, without what only one of them
 * prints, so that its expressions and its condition are compared too. Brackets
 * go, so a condition that needs them, one with OR, isn't comparable here. */
const plainIndex = (definition: string) => {
  expect(definition).not.toMatch(/\bOR\b/i);
  return definition
    .replaceAll(
      /hub_json_key\((\w+), ?'\{([\w,]+)\}'(?:::text\[\])?\)/g,
      (_all, body, path) =>
        `json_extract(${body},'$.${path.replaceAll(",", ".")}')`,
    )
    .replaceAll(/(\w+) IS JSON/g, "json_valid($1)")
    .replaceAll("IS DISTINCT FROM", "IS NOT")
    .replaceAll("~~*", "LIKE")
    .replaceAll(/::text|USING btree|ELSE NULL::bytea|public\.|[\s()]/g, "");
};

const sorted = (values: Iterable<string>) => [...values].sort();

const primaryKeyOf = (db: Database, table: string) =>
  db
    .query<{ name: string }, [string]>(
      "SELECT name FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk",
    )
    .all(table)
    .map(({ name }) => name);

function sqliteTables(version: number): Tables {
  using db = new Database(":memory:");
  for (const step of migrations.slice(0, version)) db.exec(step);
  const all = <T>(text: string, ...args: string[]) =>
    db.query<T, string[]>(text).all(...args);
  const tables: Tables = {};
  for (const { name, sql } of all<{ name: string; sql: string }>(
    "SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'",
  )) {
    const columns = all<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>("SELECT * FROM pragma_table_info(?) ORDER BY cid", name);
    const primaryKey = columns
      .filter(({ pk }) => pk)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name);
    const lists = all<{
      name: string;
      unique: number;
      origin: string;
    }>("SELECT * FROM pragma_index_list(?)", name);
    const keys = (index: string) =>
      all<{ name: string }>(
        "SELECT name FROM pragma_index_xinfo(?) WHERE key=1 ORDER BY seqno",
        index,
      ).map((column) => column.name);
    const foreign = new Map<number, string[]>();
    for (const key of all<{
      id: number;
      table: string;
      from: string;
      to: string | null;
      on_delete: string;
      on_update: string;
      seq: number;
    }>("SELECT * FROM pragma_foreign_key_list(?) ORDER BY id,seq", name)) {
      const parts = foreign.get(key.id) ?? [
        `${key.table} ${key.on_delete} ${key.on_update}`,
      ];
      // A key that names no column of the other table means its primary key.
      const to = key.to ?? primaryKeyOf(db, key.table)[key.seq];
      foreign.set(key.id, [...parts, `${key.from}>${to}`]);
    }
    tables[name] = {
      columns: columns.map(
        ({ name: column, type, notnull, dflt_value, pk }) =>
          // A SQLite primary key may hold a null where nobody forbids it.
          `${column} ${type.toLowerCase().replace("integer", "bigint")} ${notnull || pk ? "required" : "optional"} ${dflt_value ?? ""}`,
      ),
      primaryKey,
      unique: sorted(
        lists
          .filter(({ origin }) => origin === "u")
          .map((index) => keys(index.name).join()),
      ),
      foreignKeys: sorted([...foreign.values()].map((parts) => parts.join())),
      indexes: sorted(
        lists
          .filter(({ origin }) => origin === "c")
          .map(({ name: index }) =>
            plainIndex(
              all<{ sql: string }>(
                "SELECT sql FROM sqlite_schema WHERE type='index' AND name=?",
                index,
              )[0]?.sql ?? "",
            ),
          ),
      ),
      checks: sql.replace(/--.*$/gm, "").match(/\bCHECK\s*\(/g)?.length ?? 0,
    };
  }
  return tables;
}

async function postgresTables(sql: SQL): Promise<Tables> {
  const columns: {
    name: string;
    column: string;
    type: string;
    required: boolean;
    standard: string | null;
  }[] = await sql`SELECT c.relname AS name, a.attname AS column,
      format_type(a.atttypid,a.atttypmod) AS type, a.attnotnull AS required,
      pg_get_expr(d.adbin,d.adrelid) AS standard
    FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
    WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' AND c.relname<>'hub_schema'
    ORDER BY c.relname,a.attnum`;
  const constraints: {
    name: string;
    kind: string;
    columns: string[] | null;
    target: string | null;
    targets: string[] | null;
    removal: string;
    change: string;
  }[] = await sql`SELECT c.relname AS name, k.contype AS kind,
      (SELECT json_agg(a.attname ORDER BY u.at) FROM unnest(k.conkey) WITH ORDINALITY u(num,at)
        JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=u.num) AS columns,
      (SELECT json_agg(a.attname ORDER BY u.at) FROM unnest(k.confkey) WITH ORDINALITY u(num,at)
        JOIN pg_attribute a ON a.attrelid=f.oid AND a.attnum=u.num) AS targets,
      f.relname AS target, k.confdeltype AS removal, k.confupdtype AS change
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid LEFT JOIN pg_class f ON f.oid=k.confrelid
    WHERE k.connamespace='public'::regnamespace AND k.contype<>'n' AND c.relname<>'hub_schema'`;
  const indexes: { name: string; text: string }[] =
    await sql`SELECT c.relname AS name, pg_get_indexdef(i.oid) AS text
    FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_class c ON c.oid=x.indrelid
    WHERE c.relnamespace='public'::regnamespace AND c.relname<>'hub_schema'
      AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid=i.oid AND k.contype IN ('p','u'))`;
  const actions: Record<string, string> = { a: "NO ACTION", c: "CASCADE" };
  const tables: Tables = {};
  for (const name of new Set(columns.map((column) => column.name))) {
    const own = constraints.filter((constraint) => constraint.name === name);
    const of = (kind: string) => own.filter((key) => key.kind === kind);
    tables[name] = {
      columns: columns
        // SQLite has this number without a column.
        .filter((column) => column.name === name && column.column !== "rowid")
        .map(
          ({ column, type, required, standard }) =>
            `${column} ${type} ${required ? "required" : "optional"} ${(standard ?? "").replace(/::text$/, "")}`,
        ),
      primaryKey: of("p").flatMap((key) => key.columns ?? []),
      unique: sorted(of("u").map((key) => (key.columns ?? []).join())),
      foreignKeys: sorted(
        of("f").map((key) =>
          [
            `${key.target} ${actions[key.removal]} ${actions[key.change]}`,
            ...(key.columns ?? []).map(
              (column, at) => `${column}>${key.targets?.[at]}`,
            ),
          ].join(),
        ),
      ),
      indexes: sorted(
        indexes
          .filter(
            (index) => index.name === name && !index.text.endsWith("(rowid)"),
          )
          .map((index) => plainIndex(index.text)),
      ),
      checks: of("c").length,
    };
  }
  return tables;
}

const storage = (locale: "C" | undefined = "C") =>
  disposableDatabase(address ?? "", "storage", [], locale);

const count = async (sql: SQL, table: string) =>
  Number((await sql.unsafe(`SELECT count(*) AS n FROM ${table}`))[0].n);

/** Rows that both engines must refuse, and the reason both give. */
const refused = [
  ["a second instance", "INSERT INTO instance_root VALUES (2,'b',1,'m',0)"],
  [
    "an unknown partition kind",
    "INSERT INTO partition_head VALUES ('x','other',0,NULL,NULL)",
  ],
  [
    "a partition that isn't there",
    "INSERT INTO replay VALUES ('u','OP','k','gone','d','o','x',NULL,NULL,1)",
  ],
  [
    "a second open attempt",
    "INSERT INTO attempt VALUES ('work','w',2,'host','boot',1,'other',1000,NULL,NULL,NULL,1)",
  ],
  [
    "a second consumption time",
    "UPDATE effect SET consumed_ms=6 WHERE reservation='r'",
  ],
  [
    "a merge wish that isn't JSON",
    "INSERT INTO merge_wish VALUES ('work','pull','request','{')",
  ],
  [
    "seed keys that aren't JSON",
    "INSERT INTO push_seed_capture VALUES ('w','repo',NULL,'[')",
  ],
  [
    "an effect's lock without the effect",
    "INSERT INTO exclusive_target VALUES ('work','branch','ref','w',1,'gone')",
  ],
  ["a removed parent with children", "DELETE FROM attempt WHERE work_id='w'"],
] as const;

const accepted = `
  INSERT INTO instance_root VALUES (1,'sample',1,'manifest',0);
  INSERT INTO partition_head VALUES ('work','work',0,NULL,NULL),('directory','directory',0,NULL,NULL);
  INSERT INTO work_order VALUES ('work','w','target',1,1,NULL,1,'{}');
  INSERT INTO attempt VALUES ('work','w',1,'host','boot',1,'lease',1000,NULL,NULL,NULL,1);
  INSERT INTO effect VALUES ('work','r','w',1,'${"a".repeat(32)}','launch','{}','digest',1000,'running','{}',5);
  INSERT INTO trimmed_evidence (${trimmedColumns}) VALUES ('work','host','e',1,'run','[]','d',1,0,'{"run":"r\\u0000"}');
  INSERT INTO observation (p,source,event_id,revision,binding,observed_ms,coverage,details) VALUES ('tracker:t','tracker','trusted:1',1,'item',1,'complete',
    '{"observation":{"assigneeId":"a","title":"zero \\u0000 and \\\\u0000"}}')`;

test.skipIf(!address)(
  "a PostgreSQL database holds the same tables, keys and indexes as SQLite at every version",
  async () => {
    await using database = await storage();
    for (let version = 1; version <= HUB_SCHEMA_VERSION; version++) {
      await migratePostgresHub(database.owner, { target: version });
      expect(await postgresTables(database.owner)).toEqual(
        sqliteTables(version),
      );
    }
  },
  60_000,
);

test.skipIf(!address)(
  "a PostgreSQL database accepts and refuses the same rows as SQLite",
  async () => {
    await using database = await storage();
    const sql = database.owner;
    await migratePostgresHub(sql);
    using db = new Database(":memory:");
    migrateHub(db);
    db.exec(accepted);
    await sql.unsafe(accepted).simple();
    for (const [what, statement] of refused) {
      expect(() => db.exec(statement), `SQLite: ${what}`).toThrow();
      const answer = await sql.unsafe(statement).then(
        () => "accepted",
        (error: { errno?: unknown }) => String(error.errno),
      );
      // Class 23 is a violated constraint, not a statement that cannot run.
      expect(answer, `PostgreSQL: ${what}`).toMatch(/^23/);
    }
    const body = "SELECT details FROM observation";
    expect((await sql.unsafe(body))[0].details).toBe(
      (db.query(body).get() as { details: string }).details,
    );
  },
  60_000,
);

test.skipIf(!address)(
  "a PostgreSQL database sorts identifiers and folds case by bytes, as SQLite does",
  async () => {
    await using database = await storage();
    const names = ["b", "B", "ä", "a_", "a-", "é", "z", "Ä", "𝒳", "\uffff"];
    const values = names.map((name) => `('${name}')`).join();
    const text = `SELECT column1 AS name, lower(column1) AS folded FROM (VALUES ${values}) AS v ORDER BY column1`;
    using db = new Database(":memory:");
    expect([...(await database.owner.unsafe(text))]).toEqual(
      db.query<{ name: string; folded: string }, []>(text).all(),
    );
  },
  60_000,
);

/** What makes each trigger, view, index and check anew from the server's own
 * print of it, which is how `pg_dump` writes them down. */
const PRINTED = `
  SELECT format('DROP TRIGGER %I ON %s; %s',tgname,tgrelid::regclass,pg_get_triggerdef(oid)) AS text
    FROM pg_trigger WHERE NOT tgisinternal
  UNION ALL SELECT format('ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I %s',
      conrelid::regclass,conname,conname,pg_get_constraintdef(oid))
    FROM pg_constraint WHERE contype='c' AND connamespace='public'::regnamespace
  UNION ALL SELECT format('DROP VIEW %s; CREATE VIEW %s AS %s',oid::regclass,oid::regclass,pg_get_viewdef(oid))
    FROM pg_class WHERE relkind='v' AND relnamespace='public'::regnamespace
  UNION ALL SELECT format('DROP INDEX %s; %s',indexrelid::regclass,pg_get_indexdef(indexrelid))
    FROM pg_index JOIN pg_class c ON c.oid=indexrelid
    WHERE c.relnamespace='public'::regnamespace
      AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid=indexrelid)`;

test.skipIf(!address)(
  "a database put back from a dump is still the Hub's",
  async () => {
    await using database = await storage();
    const sql = database.owner;
    await migratePostgresHub(sql);
    const printed: { text: string }[] = await sql.unsafe(PRINTED);
    expect(printed.length).toBeGreaterThan(0);
    for (const { text } of printed) await sql.unsafe(text).simple();
    await requirePostgresHub(sql);
  },
  60_000,
);

test.skipIf(!address)(
  "an upgrade that is interrupted leaves the earlier version, and one that ends keeps its rows",
  async () => {
    await using database = await storage();
    const sql = database.owner;
    await migratePostgresHub(sql, { target: 5 });
    await sql
      .unsafe(
        accepted
          .split("\n")
          .slice(0, 6)
          .join("\n")
          .replace("running", "possibly-started"),
      )
      .simple();
    const interrupted = migratePostgresHub(sql, {
      beforeCommit: async (tx) => {
        await tx`SELECT pg_terminate_backend(pg_backend_pid())`;
      },
    });
    expect(
      await interrupted.then(
        () => "migrated",
        () => "lost",
      ),
    ).toBe("lost");
    const version = async () =>
      Number((await sql`SELECT version FROM hub_schema`)[0].version);
    expect(await version()).toBe(5);
    // Two programs, each with a connection of its own.
    const programs = [1, 2].map(() => new SQL(database.url, { max: 1 }));
    try {
      await Promise.all(programs.map((program) => migratePostgresHub(program)));
    } finally {
      await Promise.all(programs.map((program) => program.close()));
    }
    expect(await version()).toBe(HUB_SCHEMA_VERSION);
    expect(await count(sql, "effect")).toBe(1);
  },
  60_000,
);

/** The mark of functions that this Hub doesn't have. */
const earlier = `Jig Hub ${"0".repeat(64)}`;

/** One change to a current database that provisioning must not accept. */
const altered = [
  ["another program's table", "CREATE TABLE unrelated(id INTEGER)", /foreign/],
  [
    "another program's table in a schema of its own",
    "CREATE SCHEMA other CREATE TABLE unrelated(id INTEGER)",
    /foreign/,
  ],
  [
    "another program's functions where the Hub has its own",
    "CREATE SCHEMA hub_functions; CREATE FUNCTION hub_functions.own() RETURNS integer LANGUAGE sql RETURN 1",
    /foreign/,
  ],
  [
    "another program's function that uses one of an earlier Hub's",
    `COMMENT ON SCHEMA hub_functions IS '${earlier}';
     CREATE FUNCTION caller(a text) RETURNS boolean LANGUAGE sql RETURN hub_functions.json_valid(a)`,
    /mismatch/,
  ],
  [
    "another program's function in a schema of its own",
    `COMMENT ON SCHEMA hub_functions IS '${earlier}'; CREATE SCHEMA other;
     CREATE FUNCTION other.caller(a text) RETURNS boolean LANGUAGE sql RETURN hub_functions.json_valid(a)`,
    /foreign/,
  ],
  [
    "another program's domain that uses one of an earlier Hub's functions",
    `COMMENT ON SCHEMA hub_functions IS '${earlier}'; CREATE SCHEMA other;
     CREATE DOMAIN other.document AS text CHECK (hub_functions.json_valid(VALUE))`,
    /foreign/,
  ],
  [
    "another program's type beside an earlier Hub's functions",
    `COMMENT ON SCHEMA hub_functions IS '${earlier}';
     CREATE DOMAIN hub_functions.document AS text`,
    /foreign/,
  ],
  ["a later version", "UPDATE hub_schema SET version=99", /unsupported/],
  ["a missing index", "DROP INDEX one_attempt", /mismatch/],
  [
    "a trigger that is switched off",
    "ALTER TABLE effect DISABLE TRIGGER effect_consumed_ms_stable",
    /mismatch/,
  ],
  [
    "a check that is gone",
    "ALTER TABLE merge_wish DROP CONSTRAINT merge_wish_body_check",
    /mismatch/,
  ],
] as const;

test.skipIf(!address)(
  "a foreign, later or altered database is refused unchanged",
  async () => {
    for (const [what, change, reason] of altered) {
      await using database = await storage();
      const sql = database.owner;
      if (!change.startsWith("CREATE")) await migratePostgresHub(sql);
      await sql.unsafe(change);
      const relations = await count(sql, "pg_class");
      const functions = await count(sql, "pg_proc");
      const types = await count(sql, "pg_type");
      const refusal = await migratePostgresHub(sql).then(
        () => "migrated",
        (error: Error) => error.message,
      );
      expect(refusal, what).toMatch(reason);
      expect(await count(sql, "pg_class")).toBe(relations);
      expect(await count(sql, "pg_proc")).toBe(functions);
      expect(await count(sql, "pg_type")).toBe(types);
    }
  },
  60_000,
);

test.skipIf(!address)(
  "provisioning replaces the functions that an earlier Hub left",
  async () => {
    await using database = await storage();
    const sql = database.owner;
    await migratePostgresHub(sql);
    const functions = await count(sql, "pg_proc");
    await sql.unsafe(`COMMENT ON SCHEMA hub_functions IS '${earlier}';
      DROP FUNCTION hub_functions.json_valid(text)`);
    await expect(requirePostgresHub(sql)).rejects.toThrow(/another Hub/);
    await migratePostgresHub(sql);
    await requirePostgresHub(sql);
    expect(await count(sql, "pg_proc")).toBe(functions);
  },
  60_000,
);

test.skipIf(!address)(
  "a database whose text does not sort by bytes is refused",
  async () => {
    await using database = await disposableDatabase(
      address ?? "",
      "storage",
      [],
    );
    const refusal = await migratePostgresHub(database.owner).then(
      () => "migrated",
      (error: Error) => error.message,
    );
    expect(refusal).toMatch(/C locale/);
  },
  60_000,
);

/** Documents that SQLite takes, by the run they name. The last text in each is
 * the run as JavaScript reads it. */
const documents: readonly (readonly [string, string | undefined])[] = [
  ['{"run":"plain"}', "plain"],
  [String.raw`{"run":"plain\u0000"}`, undefined],
  [String.raw`{"run":"plain\ufffd"}`, "plain\ufffd"],
  [String.raw`{"run":"plain\ufffd0"}`, "plain\ufffd0"],
  [String.raw`{"run":"plain\ud800"}`, undefined],
  [String.raw`{"run":"plain\udc00"}`, undefined],
  [String.raw`{"run":"plain\uD83D\uDE00"}`, "plain\u{1f600}"],
  [String.raw`{"run":"plain\\u0000"}`, String.raw`plain\u0000`],
  [String.raw`{"run":"\\\ud800"}`, undefined],
  [String.raw`{"run":"\\ud800\udc00"}`, undefined],
  [String.raw`{"run":"a","title":"\u0000 \ud800 \udc00 \\ud800"}`, "a"],
  ['{"run":"b","cost":1e1000000}', "b"],
  [JSON.stringify({ run: "é".repeat(10_000) }), "é".repeat(10_000)],
  ['{"run":1}', undefined],
  ['{"run":"1"}', "1"],
];

test.skipIf(!address)(
  "a PostgreSQL index takes every document that SQLite takes and finds each run once",
  async () => {
    await using database = await storage();
    const sql = database.owner;
    await migratePostgresHub(sql);
    using db = new Database(":memory:");
    migrateHub(db);
    db.exec("INSERT INTO partition_head VALUES ('work','work',0,NULL,NULL)");
    await sql`INSERT INTO partition_head VALUES ('work','work',0,NULL,NULL)`;
    for (const [at, [document]] of documents.entries()) {
      const values = ["work", "h", `e${at}`, 1, "run", "[]", "d", 1, 0];
      db.query(
        `INSERT INTO trimmed_evidence (${trimmedColumns}) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ).run(...values, document);
      await sql`INSERT INTO trimmed_evidence (${sql.unsafe(trimmedColumns)}) VALUES ('work','h',${`e${at}`},1,'run','[]','d',1,0,${document})`;
    }
    for (const [at, [, run]] of documents.entries()) {
      if (run === undefined) continue;
      const found =
        await sql`SELECT event_id FROM trimmed_evidence WHERE p='work' AND hub_json_key(lineage,'{run}')=hub_text_key(${run})`;
      expect([...found], run.slice(0, 20)).toEqual([{ event_id: `e${at}` }]);
      expect(
        db
          .query(
            "SELECT event_id FROM trimmed_evidence WHERE p='work' AND json_extract(lineage,'$.run')=?",
          )
          .all(run),
      ).toEqual([...found]);
    }
    const [keys] =
      await sql`SELECT count(DISTINCT hub_json_key(lineage,'{run}')) AS n FROM trimmed_evidence`;
    expect(Number(keys.n)).toBe(documents.length);
  },
  60_000,
);

test.skipIf(!address)(
  "a PostgreSQL column holds every whole number that SQLite's holds",
  async () => {
    await using database = await storage();
    await migratePostgresHub(database.owner);
    const statement = `INSERT INTO partition_head VALUES ('work','work',0,NULL,NULL);
      INSERT INTO stream_delta VALUES ('work','a',1,2147483648,1,'b','{}')`;
    using db = new Database(":memory:");
    migrateHub(db);
    db.exec(statement);
    await database.owner.unsafe(statement).simple();
    const [row] = await database.owner`SELECT part FROM stream_delta`;
    expect(Number(row.part)).toBe(2_147_483_648);
  },
  60_000,
);

test.skipIf(!address)(
  "provisioning ends with its signal and refuses a version that it doesn't have",
  async () => {
    await using database = await storage();
    const other = new SQL(database.url, { max: 1 });
    try {
      for (const target of [0, 1.5, HUB_SCHEMA_VERSION + 1])
        expect(
          await migratePostgresHub(other, { target }).catch(
            (error: Error) => error.message,
          ),
        ).toMatch(/no Hub schema version/);
      await database.owner.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext('jig-hub-schema'))`;
        const waited = await migratePostgresHub(other, {
          signal: AbortSignal.timeout(200),
        }).catch((error: Error) => error.name);
        expect(waited).toBe("TimeoutError");
      });
      expect(
        await count(database.owner, "pg_class WHERE relname='hub_schema'"),
      ).toBe(0);
      const again = new SQL(database.url, { max: 1 });
      try {
        await migratePostgresHub(again);
      } finally {
        await again.close({ timeout: 1 });
      }
    } finally {
      await other.close({ timeout: 1 });
    }
  },
  60_000,
);
