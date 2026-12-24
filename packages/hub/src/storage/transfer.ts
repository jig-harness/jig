// Scope: moving a stopped Hub's rows to a database of the other engine, and the
// proof that both hold the same (design/hub-storage, "Restore and transfer").
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { type SQL, sql } from "drizzle-orm/sql";
import { HubStorageError, type Queries } from "./connection.ts";
import type { HubDatabase } from "./database.ts";
import { NUMBERED_TABLES } from "./postgres/schema.ts";
import { migrateHub } from "./schema.ts";

/** Rows that go in one statement. SQLite takes 32,766 values in one. */
const PAGE = 200;
/** What provisioning writes. A database that nobody used has nothing else. */
const PROVISIONED = ["partition_head", "instance_root"];
/** What the schema's own triggers make from the rows that went before. It is
 * compared like every table, and nobody else may write it. */
const DERIVED = ["head_change"];

type Cell = string | bigint | null;
type Row = Readonly<Record<string, Cell>>;

interface StoredTable {
  readonly name: string;
  readonly columns: readonly string[];
  /** The primary key. */
  readonly key: readonly string[];
}

export interface TableProof {
  readonly table: string;
  readonly rows: number;
  readonly digest: string;
}

/** Every table of the Hub's schema, a referenced one before those that refer to
 * it: the order in which the steps make them. */
function storedTables(): readonly StoredTable[] {
  using db = new Database(":memory:");
  migrateHub(db);
  return db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY rowid",
    )
    .all()
    .map(({ name }) => {
      const columns = db
        .query<{ name: string; pk: number }, [string]>(
          "SELECT name,pk FROM pragma_table_info(?) ORDER BY cid",
        )
        .all(name);
      return {
        name,
        columns: [
          // Statements ask for the order in which these rows came.
          ...(NUMBERED_TABLES.has(name) ? ["rowid"] : []),
          ...columns.map((column) => column.name),
        ],
        key: columns
          .filter(({ pk }) => pk > 0)
          .sort((a, b) => a.pk - b.pk)
          .map((column) => column.name),
      };
    });
}

const named = (names: readonly string[]) =>
  sql.raw(names.map((name) => `"${name}"`).join(","));
const listed = (cells: readonly Cell[]) =>
  sql`(${sql.join(
    cells.map((cell) => sql`${cell}`),
    sql`,`,
  )})`;

const refuse = (message: string): never => {
  throw new HubStorageError("invalid-database", message);
};

const cellsOf = ({ name, columns }: StoredTable, row: Row): readonly Cell[] =>
  columns.map((column) => {
    const cell = row[column];
    return cell === null || typeof cell === "string" || typeof cell === "bigint"
      ? cell
      : refuse(`${name}.${column} holds what no Hub writes`);
  });

/** The whole table in pages, by its key. */
function* pagesOf(db: Queries, table: StoredTable) {
  const { name, columns, key } = table;
  const from = sql.raw(`"${name}"`);
  const by = named(key);
  let after: SQL | undefined;
  for (;;) {
    const rows = db.all<Row>(
      sql`SELECT ${named(columns)} FROM ${from} ${after ? sql`WHERE (${by})>${after}` : sql``} ORDER BY ${by} LIMIT ${PAGE}`,
    );
    const last = rows.at(-1);
    if (!last) return;
    yield rows.map((row) => cellsOf(table, row));
    if (rows.length < PAGE) return;
    after = listed(key.map((column) => last[column] ?? null));
  }
}

const countOf = (db: Queries, { name }: StoredTable) =>
  Number(
    db.all<{ rows: bigint }>(
      sql`SELECT count(*) AS rows FROM ${sql.raw(`"${name}"`)}`,
    )[0]?.rows,
  );

/** A null, a number and a text have each a form of their own. */
const digestOfRow = (cells: readonly Cell[]) =>
  createHash("sha256")
    .update(
      `[${cells
        .map((cell) =>
          typeof cell === "string" ? JSON.stringify(cell) : String(cell),
        )
        .join(",")}]`,
    )
    .digest();

const DIGEST_BYTES = 32;

/** One digest over all of them, sorted. They stay packed, at 36 bytes a row, so
 * a table of millions of rows fits. */
function digestOfAll(pages: readonly Buffer[]) {
  const packed = Buffer.concat(pages);
  const order = Uint32Array.from(
    { length: packed.length / DIGEST_BYTES },
    (_, at) => at,
  ).sort((a, b) =>
    packed.compare(
      packed,
      b * DIGEST_BYTES,
      (b + 1) * DIGEST_BYTES,
      a * DIGEST_BYTES,
      (a + 1) * DIGEST_BYTES,
    ),
  );
  const all = createHash("sha256");
  for (const at of order)
    all.update(packed.subarray(at * DIGEST_BYTES, (at + 1) * DIGEST_BYTES));
  return all.digest("hex");
}

/** What the table holds: how many rows, and a digest over the sorted digests of
 * each. The engines sort a few texts otherwise, digests all the same. */
function proofOf(
  db: Queries,
  table: StoredTable,
  onPage: (rows: readonly (readonly Cell[])[]) => void = () => undefined,
): TableProof {
  const digests: Buffer[] = [];
  let count = 0;
  for (const page of pagesOf(db, table)) {
    onPage(page);
    digests.push(Buffer.concat(page.map(digestOfRow)));
    count += page.length;
  }
  // A key with a null in it is not greater or less than another.
  if (count !== countOf(db, table))
    refuse(`${table.name} has rows without a whole key`);
  return { table: table.name, rows: count, digest: digestOfAll(digests) };
}

export const databaseProof = (db: Queries): readonly TableProof[] =>
  storedTables().map((table) => proofOf(db, table));

/** A page of reads, the earliest first. PostgreSQL runs the triggers that make
 * `head_change` when the whole page is written, one row after the other, and
 * each takes the reads before its own as judged already. */
function inTime(
  { columns }: StoredTable,
  rows: readonly (readonly Cell[])[],
): readonly (readonly Cell[])[] {
  const [observed = 0, revision = 0, event = 0] = [
    "observed_ms",
    "revision",
    "event_id",
  ].map((column) => columns.indexOf(column));
  const order = (a: Cell | undefined, b: Cell | undefined) =>
    Number(BigInt(a ?? 0) - BigInt(b ?? 0));
  return rows.toSorted(
    (a, b) =>
      order(a[observed], b[observed]) ||
      order(a[revision], b[revision]) ||
      Buffer.compare(
        Buffer.from(String(a[event])),
        Buffer.from(String(b[event])),
      ),
  );
}

/** Copy every row into an unused database, inside its open transaction. Then
 * read them back there and compare. Any difference leaves nothing. */
function copyRows(
  from: Queries,
  to: Queries,
  /** What this engine needs to take the number of a row as it is given. */
  numbers: SQL,
): readonly TableProof[] {
  const tables = storedTables();
  for (const table of tables)
    if (!PROVISIONED.includes(table.name) && countOf(to, table))
      refuse("the database to fill has rows of its own");
  for (const name of PROVISIONED)
    to.run(sql`DELETE FROM ${sql.raw(`"${name}"`)}`);
  return tables.map((table) => {
    const { name, columns } = table;
    const into = sql`INSERT INTO ${sql.raw(`"${name}"`)}(${named(columns)}) ${
      columns.includes("rowid") ? numbers : sql``
    } VALUES `;
    const given = proofOf(from, table, (page) => {
      const rows = name === "observation" ? inTime(table, page) : page;
      if (!DERIVED.includes(name))
        to.run(sql`${into}${sql.join(rows.map(listed), sql`,`)}`);
    });
    const stored = proofOf(to, table);
    if (stored.rows !== given.rows || stored.digest !== given.digest)
      refuse(`${name} did not arrive as it was`);
    return given;
  });
}

/** Fill an unused database with what a stopped Hub's holds. The caller has made
 * sure that no Hub serves from either. */
export function transferDatabase(from: HubDatabase, to: HubDatabase) {
  return from.read((source) => {
    let proof: readonly TableProof[] = [];
    to.fill((target, numbers) => {
      proof = copyRows(source, target, numbers);
    });
    return proof;
  });
}
