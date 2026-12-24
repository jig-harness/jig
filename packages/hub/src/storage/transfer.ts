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

/** What the table holds: how many rows, and a digest over the sorted digests of
 * each. The engines sort a few texts otherwise, digests all the same. */
function proofOf(
  db: Queries,
  table: StoredTable,
  onPage: (rows: readonly (readonly Cell[])[]) => void = () => undefined,
): TableProof {
  const digests: Buffer[] = [];
  for (const page of pagesOf(db, table)) {
    onPage(page);
    digests.push(...page.map(digestOfRow));
  }
  // A key with a null in it is not greater or less than another.
  if (digests.length !== countOf(db, table))
    refuse(`${table.name} has rows without a whole key`);
  const all = createHash("sha256");
  for (const digest of digests.sort(Buffer.compare)) all.update(digest);
  return {
    table: table.name,
    rows: digests.length,
    digest: all.digest("hex"),
  };
}

export const databaseProof = (db: Queries): readonly TableProof[] =>
  storedTables().map((table) => proofOf(db, table));

/** Copy every row into an unused database, inside its open transaction. Then
 * read them back there and compare. Any difference leaves nothing. */
export function copyRows(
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
    const given = proofOf(from, table, (rows) =>
      to.run(sql`${into}${sql.join(rows.map(listed), sql`,`)}`),
    );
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
