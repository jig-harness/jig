// One statement, two engines: what SQLite answers, PostgreSQL answers. The
// expressions are the kinds that the Hub's statements are made of, over stored
// values of every kind that a document can hold.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import {
  openPostgresStorage,
  provisionPostgres,
} from "../../packages/hub/src/storage/postgres/connection.ts";
import {
  heldValue,
  storedAnswer,
} from "../../packages/hub/src/storage/postgres/values.ts";
import { postgresText } from "../../packages/hub/src/storage/postgres/dialect.ts";
import { DIFFERENCES } from "../../packages/hub/src/storage/postgres/differences.ts";
import { instance } from "../design/hub-storage-fixture.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

/** One row for each: a document with this value, a number and a text. */
const rows: readonly (readonly [string, number | null, string | null])[] = [
  ['{"v":1}', 1, "1"],
  ['{"v":0}', 0, "0"],
  ['{"v":-3}', -3, "-3"],
  ['{"v":10}', 10, "10"],
  ['{"v":2.5}', 2, "2.5"],
  ['{"v":1800000000000}', 1_800_000_000_000, "z"],
  ['{"v":"1"}', 1, "a"],
  ['{"v":"10"}', 9, "A"],
  ['{"v":"a"}', null, "a"],
  ['{"v":"B"}', 3, "b"],
  ['{"v":"b_%"}', 3, "b_%"],
  ['{"v":""}', 0, ""],
  ['{"v":" 7 x"}', 7, "ä"],
  ['{"v":"ä𝒳"}', 7, "ä𝒳"],
  ['{"v":"quo\\"te\\\\ \\n"}', 7, 'quo"te\\ \n'],
  ['{"v":true}', 1, "true"],
  ['{"v":false}', 0, "false"],
  ['{"v":null}', null, null],
  ["{}", null, null],
  ['{"v":{"b":1,"a":["x y",null]}}', 5, '{"b":1,"a":["x y",null]}'],
  ['{"v":[2,"1",{"k":"w"}],"w":"last"}', 5, '[2,"1",{"k":"w"}]'],
  ['{"w":{"10":1,"2":2},"v":[]}', 6, "[]"],
];

const V = "json_extract(body,'$.v')";
const signs = ["=", "<>", "<", "<=", ">", ">=", "IS", "IS NOT"];
const comparands = ["1", "0", "10", "'1'", "'a'", "''", "n", "t", V, "NULL"];

/** Expressions as the Hub's statements write them. */
const expressions: readonly string[] = [
  ...signs.flatMap((sign) =>
    comparands.flatMap((other) => [
      `${V} ${sign} ${other}`,
      `${other} ${sign} ${V}`,
      // SQLite would turn a number into a text for these: see `refused`.
      ...(["1", "0", "10", "n"].includes(other) ? [] : [`t ${sign} ${other}`]),
    ]),
  ),
  ...signs.flatMap((sign) => [`n ${sign} 1`, `n ${sign} n`]),
  // Words that JSON writes without quotes: a stored `true` is 1 for SQLite.
  ...["true", "false", "null"].flatMap((word) => [`${V}='${word}'`]),
  `${V} IN (1,10)`,
  `${V} IN ('1','a','')`,
  `${V} NOT IN ('1','a')`,
  `${V} IN (SELECT value FROM json_each('[1,"a","10",0]'))`,
  `t IN (SELECT value FROM json_each('["1","a","A"]'))`,
  `n IN (SELECT value FROM json_each('[1,7]'))`,
  // The same with columns that the Hub's tables have.
  `EXISTS (SELECT 1 FROM json_each('[1,"a","10",0,2.5,"7 x"]') AS k WHERE revision=k.value)`,
  `EXISTS (SELECT 1 FROM json_each('["1","b"]') AS k WHERE work_id=k.value)`,
  ...[`work_id`, `revision`, V].flatMap((left) =>
    [
      `[1,"a","10",0,2.5,"7 x"]`,
      `["1","b",true]`,
      `[]`,
      `[null,1,"1"]`,
    ].flatMap((list) => [
      `${left} IN (SELECT value FROM json_each('${list}'))`,
      `${left} NOT IN (SELECT value FROM json_each('${list}'))`,
    ]),
  ),
  `(t,body) IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each('[["a","{\\"v\\":\\"a\\"}"],[1,"{\\"v\\":1}"]]'))`,
  `n BETWEEN 1 AND 5 AND 1`,
  `n BETWEEN 0 AND 1 OR t='a'`,
  "t LIKE 'A'",
  "t LIKE 'b%'",
  "t NOT LIKE 'A%'",
  `${V} LIKE 'b%'`,
  `CAST(${V} AS TEXT)`,
  `CAST(${V} AS INTEGER)`,
  `CAST(${V} AS REAL)`,
  "CAST(t AS INTEGER)",
  "CAST(n AS TEXT)",
  "CAST(n AS REAL)",
  `COALESCE(${V},'')`,
  `COALESCE(${V},0)`,
  `COALESCE(${V},t,'none')`,
  `COALESCE(${V},json_extract(body,'$.w'))`,
  `COALESCE(${V},n)`,
  `COALESCE(n,0)`,
  `ifnull(t,'')`,
  `NULLIF(${V},'a')`,
  `CASE WHEN ${V}=1 THEN 1 ELSE 0 END`,
  `CASE ${V} WHEN 'a' THEN 'first' WHEN 1 THEN 'one' END`,
  `typeof(${V})`,
  "typeof(n)",
  "typeof(t)",
  "body -> '$.v'",
  "json_type(body,'$.v')",
  "json_type(body)",
  "json_type(body,'$.v')='text'",
  "json_type(body,'$.v[0]')",
  "json_array_length(body)",
  "CASE WHEN json_valid(t) THEN json_array_length(t) END",
  `CASE json_type(body,'$.v') WHEN 'array' THEN json_array_length(${V}) END`,
  "json_valid(body)",
  "json_valid(t)",
  "json_extract(body,'$.v[1]')",
  "json_extract(body,'$.v[2].k')",
  "json_extract(body,'$.v[#-1]')",
  "json_extract(body,'$.w.\"10\"')",
  `json_quote(${V})`,
  "json_quote(t)",
  "json_quote(n)",
  `json_array(${V},t,n,NULL,1,'x')`,
  "json_array(json_array(n),t)",
  `'repo:' || json_array(t,n)`,
  `${V} || ':' || n`,
  "t || t",
  `json_object('b',${V},'a',t,'n',n)`,
  "json_set(body,'$.v',n)",
  "json_set(body,'$.v',t,'$.new',1)",
  "json_set(body,'$.new.deep',1)",
  "json_set(body,'$.v',json('[1, \"a b\"]'))",
  "json_replace(body,'$.v',t,'$.new',1)",
  "json_remove(body,'$.v')",
  "json_remove(body,'$.v','$.w')",
  "json_remove(body,'$.gone')",
  'json(\'{ "a" : [ 1, "x  y" ] }\')',
  `length(${V})`,
  "length(t)",
  "octet_length(t)",
  "lower(t)",
  "instr(t,'a')",
  "substr(t,2)",
  "substr(t,1,1)",
  "replace(t,'a','-')",
  "n+1",
  "n-1",
  "n*2",
  "n/2",
  "max(n,3)",
  "min(n,3)",
  "(COALESCE(n>1,0) AND t='A')",
  "EXISTS (SELECT 1 FROM sample AS o WHERE o.n=s.n AND o.id<>s.id)",
  "(SELECT json_group_array(value) FROM (SELECT value FROM json_each(body,'$.v') WHERE type NOT IN ('object','array') ORDER BY key))",
  "(SELECT count(*) FROM json_each(body))",
  "(SELECT json_group_array(key) FROM (SELECT key FROM json_each(body) ORDER BY key))",
  "(SELECT json_group_array(type) FROM (SELECT type FROM json_each(body) ORDER BY key))",
];

/** What SQLite answers and PostgreSQL refuses: a statement that comes to use
 * one of these fails its first test there, and never answers otherwise. */
const refused: readonly string[] = [
  "t=1",
  "t=n",
  "t<n",
  "n='1'",
  "n AND 1",
  "NOT n",
  "(n>1)+(t='a')",
  "(n,t) IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each('[[1,\"1\"]]'))",
  "avg(n)",
  "group_concat(t)",
  "printf('%d',n)",
  "n GLOB '1*'",
];

/** Whole statements, where the order or a sum over rows is what may differ. */
const statements: readonly string[] = [
  "SELECT id FROM sample ORDER BY n,id",
  "SELECT id FROM sample ORDER BY n DESC,id",
  "SELECT id FROM sample ORDER BY t,id",
  "SELECT id FROM sample ORDER BY t DESC,id DESC",
  `SELECT id FROM sample ORDER BY ${V},id`,
  `SELECT id FROM sample ORDER BY ${V} DESC,id`,
  `SELECT id FROM sample ORDER BY ${V}=1 DESC,id`,
  "SELECT id FROM sample ORDER BY id LIMIT -1 OFFSET 3",
  "SELECT id FROM sample WHERE 1 AND n=7 ORDER BY id",
  "SELECT id FROM sample WHERE 0 OR (1) ORDER BY id",
  "SELECT id FROM sample INDEXED BY sample_n WHERE n=7 ORDER BY id",
  "SELECT a.id FROM sample AS a CROSS JOIN sample AS b ON b.id=a.id AND b.n=7 ORDER BY +a.id",
  `SELECT max(${V}) AS a,min(${V}) AS b,max(n) AS c,min(t) AS d,sum(n) AS e,sum(n>1) AS f,count(*) AS g,max(t='a') AS h FROM sample WHERE n<>1800000000000`,
  "SELECT sum(n) AS a,max(n) AS b,json_group_array(n) AS c FROM sample WHERE id<0",
  "SELECT id,row_number() OVER (ORDER BY t DESC,id) AS a,sum(n) OVER (ORDER BY id) AS b FROM sample ORDER BY id",
  "SELECT n,count(*) AS c FROM sample GROUP BY n ORDER BY n",
  // A value from a document under the name of a text column.
  `SELECT id FROM (SELECT id,${V} AS work_id FROM sample) AS o WHERE work_id IN (SELECT value FROM json_each('[1,"a"]')) ORDER BY id`,
];

const value = sql.raw(V);
const parameters: readonly SQL[] = [
  ...signs.flatMap((sign) =>
    [1, 0, 10, 2.5, "1", "a", "", null].flatMap((other) => [
      sql`${value} ${sql.raw(sign)} ${other}`,
      sql`${other} ${sql.raw(sign)} ${value}`,
      sql`CAST(${value} AS TEXT) ${sql.raw(sign)} ${String(other)}`,
      sql`COALESCE(${value},${other ?? 0}) ${sql.raw(sign)} ${other}`,
    ]),
  ),
  ...signs.flatMap((sign) => [
    sql`n ${sql.raw(sign)} ${7}`,
    sql`n ${sql.raw(sign)} ${null}`,
    sql`t ${sql.raw(sign)} ${"b"}`,
    sql`(n,id) ${sql.raw(sign)} (${7},${12})`,
  ]),
  sql`${value} IN (${1},${"a"},${"10"})`,
  sql`${1} AND n=${7}`,
  sql`n=${7} OR ${0}`,
  sql`t LIKE ${"A%"}`,
  sql`json_set(body,'$.v',${"x"},'$.n',${3})`,
  sql`json_array(${"x"},${3},${null},${value})`,
  sql`COALESCE(t,${"none"})`,
  sql`n+${1}`,
  sql`${"a:"} || t`,
  sql`id IN (SELECT id FROM sample ORDER BY id LIMIT ${3})`,
  sql`id IN (SELECT id FROM sample ORDER BY id LIMIT ${-1})`,
];

type Row = Record<string, unknown>;
const answers = (db: Queries, query: SQL) => {
  try {
    return db.all<Row>(query);
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
};

async function engines() {
  const database = await disposableDatabase(address ?? "", "storage", [], "C");
  const config = { url: database.url.href, instance, timeoutMs: 30_000 };
  await provisionPostgres(config);
  const store = await openPostgresStorage(config);
  const sqlite = new Database(":memory:", { safeIntegers: true });
  const lite: Queries = drizzle(sqlite);
  for (const db of [lite, store.db]) {
    db.run(
      sql`CREATE TEMP TABLE sample (id BIGINT, body TEXT, n BIGINT, t TEXT, revision BIGINT, work_id TEXT)`,
    );
    db.run(sql`CREATE INDEX sample_n ON sample(n)`);
    for (const [id, [body, n, t]] of rows.entries())
      db.run(
        sql`INSERT INTO sample VALUES (${id},${body},${n},${t},${n},${t})`,
      );
  }
  return {
    lite,
    postgres: store.db,
    async [Symbol.asyncDispose]() {
      sqlite.close();
      store[Symbol.dispose]();
      await database[Symbol.asyncDispose]();
    },
  };
}

test("every named difference is still in one of the Hub's statements", () => {
  const storage = join(import.meta.dir, "../../packages/hub/src/storage");
  const plain = (text: string) =>
    text.replaceAll(/\$\{[^{}]*\}/g, "?").replaceAll(/\s+/g, "");
  const source = [...new Bun.Glob("**/*.ts").scanSync(storage)]
    .filter((name) => !name.startsWith("postgres/"))
    .map((name) => plain(readFileSync(join(storage, name), "utf8")))
    .join("\n");
  const unused = DIFFERENCES.map(({ sqlite }) => sqlite).filter(
    (text) => !source.includes(plain(text)),
  );
  expect(unused).toEqual([]);
});

/** These need no server: a text, the types of its parameters, what it becomes. */
const rewritten: readonly (readonly [string, readonly string[], string])[] = [
  [
    "SELECT a FROM t INDEXED BY i WHERE +b=$1 ORDER BY a DESC",
    ["::bigint"],
    "SELECT a FROM t WHERE b=$1::bigint ORDER BY a DESC NULLS LAST",
  ],
  [
    "SELECT 1 FROM t WHERE a LIKE 'x' AND 1 AND b IS NOT $1 LIMIT $2",
    ["", "::bigint"],
    "SELECT 1 FROM t WHERE a ILIKE 'x'::varchar AND TRUE AND b IS DISTINCT FROM $1 LIMIT NULLIF($2::bigint,-1)",
  ],
  [
    "SELECT COALESCE(json_extract(a,'$.x'),0) FROM t JOIN u COLLATE BINARY",
    [],
    "SELECT COALESCE(json_extract(a,'$.x'::varchar),to_jsonb(0)) FROM t CROSS JOIN u",
  ],
  [
    "SELECT json_extract(a,'$.x')='open' AND json_extract(a,'$.x')='true' AND json_extract(a,'$.x')='1'",
    [],
    "SELECT hub_text(a,'$.x'::varchar)='open'::varchar AND json_extract(a,'$.x'::varchar)='true'::varchar AND json_extract(a,'$.x'::varchar)='1'::varchar",
  ],
  [
    "SELECT 1 FROM t WHERE work_id NOT IN (SELECT value FROM json_each($1)) AND other IN (SELECT value FROM json_each($2))",
    ["::varchar", "::varchar"],
    "SELECT 1 FROM t WHERE work_id <> ALL((SELECT hub_texts($1::varchar))::text[]) AND other = ANY((SELECT hub_values($2::varchar))::jsonb[])",
  ],
  // The index on this time serves these words, and no others.
  [
    "SELECT 1 FROM observation AS o WHERE COALESCE(o.occurred_ms,o.observed_ms)>=$1 AND COALESCE(o.occurred_ms,o.observed_ms)<$2 ORDER BY COALESCE(o.occurred_ms,o.observed_ms),o.source,o.event_id,o.revision",
    ["::bigint", "::bigint"],
    "SELECT 1 FROM observation AS o WHERE COALESCE(o.occurred_ms,o.observed_ms)>=as_integer($1::bigint) AND COALESCE(o.occurred_ms,o.observed_ms)<as_integer($2::bigint) ORDER BY COALESCE(o.occurred_ms,o.observed_ms) NULLS LAST,o.source NULLS LAST,o.event_id NULLS LAST,o.revision NULLS LAST",
  ],
  [
    "SELECT head_sha AS headSha FROM t AS i",
    [],
    'SELECT head_sha AS "headSha" FROM t AS i',
  ],
  [
    "INSERT OR IGNORE INTO t VALUES ('it''s -- 1',$1)",
    ["::varchar"],
    "INSERT INTO t VALUES ('it''s -- 1'::varchar,$1::varchar) ON CONFLICT DO NOTHING",
  ],
];

test("a statement is rewritten where PostgreSQL needs it, and nowhere else", () => {
  const plain = (text: string) => text.replaceAll(/\s+/g, " ").trim();
  for (const [sqlite, types, postgres] of rewritten)
    expect(plain(postgresText(sqlite, types))).toBe(postgres);
});

test("a text comes back as it was, also with the character PostgreSQL can't hold", () => {
  const texts = [
    "plain",
    "\0",
    "a\0b\0",
    "says \\u0000 in words",
    "\uFDD0",
    "\0\uFDD0\0\uFDD1\uFDD2\uFDD0\uFDD1\uFDD0\uFDD2",
    "says \\ufdd0 and \\uFdD0 in words",
    JSON.stringify({ text: "\0 and \\u0000 and \\\\u0000" }),
    String.raw`{"text":"\u0000\uFDD0\uFdD0\ufdd1\\ufdd0\\\ufdd0"}`,
  ];
  for (const text of texts) {
    const held = heldValue(text);
    expect(held).not.toMatch(/\0|\\u0000/);
    expect(storedAnswer([{ text: held }], [])).toEqual([{ text }]);
  }
  // A document still says the same as the value that is taken out of it.
  const value = "\0\\u0000\uFDD0\\ufdd0\\\uFDD0";
  const documents = [
    JSON.stringify(value),
    JSON.stringify(value).replaceAll("\uFDD0", "\\uFDD0"),
  ];
  for (const document of documents) {
    expect(JSON.parse(document)).toBe(value);
    expect(JSON.parse(String(heldValue(document)))).toBe(heldValue(value));
  }
});

test.skipIf(!address)(
  "PostgreSQL gives SQLite's answer to every kind of expression",
  async () => {
    await using both = await engines();
    const other: string[] = [];
    const queries = [
      ...[...expressions.map((text) => sql.raw(text)), ...parameters].map(
        (text) => sql`SELECT id,(${text}) AS v FROM sample AS s ORDER BY id`,
      ),
      ...statements.map((text) => sql.raw(text)),
    ];
    for (const query of queries) {
      const want = answers(both.lite, query);
      const got = answers(both.postgres, query);
      if (Bun.deepEquals(want, got, true)) continue;
      const at =
        Array.isArray(want) && Array.isArray(got)
          ? want.findIndex((row, i) => !Bun.deepEquals(row, got[i], true))
          : -1;
      const show = (found: unknown) =>
        Bun.inspect(at < 0 ? found : (found as Row[])[at], { compact: true });
      const { sql: text, params } = new SQLiteSyncDialect().sqlToQuery(query);
      other.push(
        `${text} ${JSON.stringify(params)}\n  SQLite: ${show(want)}\n  PostgreSQL: ${show(got)}`,
      );
    }
    expect(other).toEqual([]);
  },
  60_000,
);

test.skipIf(!address)(
  "PostgreSQL refuses what it would answer otherwise",
  async () => {
    await using both = await engines();
    const taken = refused.filter((text) => {
      const query = sql.raw(`SELECT ${text} AS v FROM sample`);
      expect(answers(both.lite, query), text).toBeArray();
      return Array.isArray(answers(both.postgres, query));
    });
    expect(taken).toEqual([]);
  },
  60_000,
);
