// Scope: the stored form of one `source_item` row: its decided columns, the
// revision that decided each fact family and the presence of each field.
import { sql } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  type Queries,
  storedInteger,
} from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import {
  type Cell,
  FACT_COLUMNS,
  type FactColumn,
  type FactColumns,
} from "./source-facts.ts";
import type {
  FamilyRevision,
  FieldPresence,
  SourceItemRef,
} from "./source-model.ts";

/** Kept in `presence` beside the fields while no read has settled whether an
 * item a complete scan missed still exists. */
const UNVERIFIED = "stale-unverified";
export const UNVERIFIED_KEY = "item";

export interface ItemRow extends SourceItemRef {
  readonly kind: "issue" | "pull";
  readonly prNumber: number | null;
  readonly evidenceRevision: number;
  readonly columns: FactColumns;
  readonly families: Record<string, FamilyRevision>;
  readonly presence: Record<string, FieldPresence>;
  unverified: boolean;
}

export type StoredRow = Record<FactColumn, unknown> & {
  readonly p: string;
  readonly item: string;
  readonly source_kind: string;
  readonly pr_number: bigint | null;
  readonly evidence_rev: bigint;
  readonly family_revision: string;
  readonly presence: string;
};

function damaged(what: string): never {
  throw new HubStorageError(
    "invalid-database",
    `invalid stored Hub item ${what}`,
  );
}

export function storedRecord(
  body: string,
  what: string,
): Record<string, unknown> {
  const value = parseStoredJson(body);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    damaged(what);
  return value as Record<string, unknown>;
}

export function storedCell(column: string, value: unknown): Cell {
  if (value === null) return null;
  if (typeof value === "string" && value.isWellFormed()) return value;
  if (typeof value === "bigint" || typeof value === "number")
    return storedInteger(value, `source_item.${column}`);
  return damaged(column);
}

export function storedFamily(value: unknown): FamilyRevision {
  if (typeof value !== "object" || value === null) damaged("family");
  const { revision, trust, coverage } = value as Record<string, unknown>;
  if (trust !== "connector" && trust !== "trusted") damaged("family trust");
  if (
    coverage !== "complete" &&
    coverage !== "partial" &&
    coverage !== "unknown"
  )
    damaged("family coverage");
  return {
    revision: storedInteger(revision, "source_item.family_revision", 1),
    trust,
    coverage,
  };
}

export function storedPresence(value: unknown): FieldPresence {
  return value === "null" || value === "empty" || value === "value"
    ? value
    : damaged("presence");
}

export function decodeRow(row: StoredRow): ItemRow {
  if (row.source_kind !== "issue" && row.source_kind !== "pull")
    damaged("kind");
  const { [UNVERIFIED_KEY]: mark, ...fields } = storedRecord(
    row.presence,
    "presence",
  );
  if (mark !== undefined && mark !== UNVERIFIED) damaged("presence");
  const entries = Object.entries(storedRecord(row.family_revision, "family"));
  return {
    partition: row.p,
    item: row.item,
    kind: row.source_kind,
    prNumber:
      row.pr_number === null
        ? null
        : storedInteger(row.pr_number, "source_item.pr_number", 1),
    evidenceRevision: storedInteger(
      row.evidence_rev,
      "source_item.evidence_rev",
      1,
    ),
    columns: Object.fromEntries(
      FACT_COLUMNS.map((column) => [column, storedCell(column, row[column])]),
    ) as FactColumns,
    families: Object.fromEntries(
      entries.map(([family, value]) => [family, storedFamily(value)]),
    ),
    presence: Object.fromEntries(
      Object.entries(fields).map(([field, value]) => [
        field,
        storedPresence(value),
      ]),
    ),
    unverified: mark === UNVERIFIED,
  };
}

export function emptyRow(
  ref: SourceItemRef,
  kind: ItemRow["kind"],
  prNumber: number | null,
): ItemRow {
  return {
    ...ref,
    kind,
    prNumber,
    evidenceRevision: 0,
    columns: Object.fromEntries(
      FACT_COLUMNS.map((column) => [column, null]),
    ) as FactColumns,
    families: {},
    presence: {},
    unverified: false,
  };
}

export function readRow(
  db: Queries,
  partition: string,
  item: string,
): ItemRow | undefined {
  const row = first<StoredRow>(
    db,
    sql`SELECT * FROM source_item WHERE p=${partition} AND item=${item}`,
  );
  return row && decodeRow(row);
}

const columnNames = sql.raw(FACT_COLUMNS.join(","));
const columnUpdates = sql.raw(
  FACT_COLUMNS.map((column) => `${column}=excluded.${column}`).join(","),
);

/** Write the whole row as decided at `evidenceRevision`. */
export function writeRow(tx: Queries, row: ItemRow, evidenceRevision: number) {
  const values = sql.join(
    FACT_COLUMNS.map((column) => sql`${row.columns[column]}`),
    sql`,`,
  );
  const presence = canonicalJson({
    ...row.presence,
    ...(row.unverified ? { [UNVERIFIED_KEY]: UNVERIFIED } : {}),
  });
  tx.run(sql`INSERT INTO source_item
      (p,item,source_kind,pr_number,family_revision,evidence_rev,presence,${columnNames})
    VALUES (${row.partition},${row.item},${row.kind},${row.prNumber},
      ${canonicalJson(row.families)},${evidenceRevision},${presence},${values})
    ON CONFLICT(p,item) DO UPDATE SET family_revision=excluded.family_revision,
      evidence_rev=excluded.evidence_rev,presence=excluded.presence,${columnUpdates}`);
}
