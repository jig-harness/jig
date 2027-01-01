// Scope: an item whose own row is damaged, as far as it can be read. Each stored
// value is decoded alone. One that can't be is left out and named as lost, and
// never replaced by another, because a 0 or an empty text would be a claim.
import { storedInteger } from "./connection.ts";
import { readable } from "./past-damage.ts";
import { FACT_COLUMNS, type FactColumn } from "./source-facts.ts";
import { decodeFacets, type FacetedRow, viewOf } from "./source-items.ts";
import type { SourceItemView } from "./source-model.ts";
import {
  emptyRow,
  type ItemRow,
  storedCell,
  storedFamily,
  storedPresence,
  storedRecord,
  UNVERIFIED_KEY,
} from "./source-row.ts";

/** A part of an item's row that can't be read. */
export type LostFact = FactColumn | "pr_number" | "presence" | "facets";

export interface PlainItem {
  readonly item: SourceItemView;
  readonly lost: ReadonlySet<LostFact>;
}

/** Where `presence` says of a fact that its source named none. Nobody can tell
 * that of a value that is lost. */
const NAMED_NONE: Partial<Record<FactColumn, string>> = {
  closed_ms: "closedAtMs",
  priority: "priority",
  epic_id: "epicId",
  parent_id: "parentIssueId",
  assignee: "assignee",
  assignee_id: "assigneeId",
};

/** A stored text, or null where there is none that can be read. */
export const plainText = (value: unknown): string | null =>
  typeof value === "string" && value.isWellFormed() ? value : null;

/** A stored number, or null where there is none that can be read. */
export const plainNumber = (value: unknown, minimum = 0): number | null =>
  value === null
    ? null
    : (readable(() => storedInteger(value, "source_item", minimum)) ?? null);

/** The members of a stored document that can be read. */
function members<T>(
  body: string,
  what: string,
  decode: (value: unknown) => T,
): { readonly found: Record<string, T>; readonly isWhole: boolean } {
  const document = readable(() => storedRecord(body, what));
  const all = Object.entries(document ?? {}).filter(
    ([name]) => name !== UNVERIFIED_KEY,
  );
  const found = all.flatMap(([name, value]) => {
    const member = readable(() => decode(value));
    return member === undefined ? [] : [[name, member] as const];
  });
  return {
    found: Object.fromEntries(found),
    isWhole: document !== undefined && found.length === all.length,
  };
}

/** The row as far as each column and each facet can join it. A value does only
 * if the whole can still be decoded. */
function joined(row: FacetedRow, start: ItemRow, lost: Set<LostFact>) {
  let known = start;
  for (const column of FACT_COLUMNS) {
    const next = readable(() => {
      const cell = storedCell(column, row[column]);
      const more = { ...known, columns: { ...known.columns, [column]: cell } };
      viewOf(more, new Map());
      return more;
    });
    if (next) known = next;
    else lost.add(column);
  }
  for (const column of lost) {
    const field = NAMED_NONE[column as FactColumn];
    if (field) delete known.presence[field];
  }
  const facets = new Map<string, readonly string[]>();
  const stored = readable(() => decodeFacets(row.facets));
  if (!stored) lost.add("facets");
  for (const [name, values] of stored ?? [])
    if (readable(() => viewOf(known, new Map([...facets, [name, values]]))))
      facets.set(name, values);
    else lost.add("facets");
  return viewOf(known, facets);
}

/** What can be read of the row. It is never told as verified. An item without a
 * kind or a revision can't be shown at all; `revision` stands in for its own
 * where the Hub judged the item at a known one. */
export function decodePlainly(
  row: FacetedRow,
  revision?: number,
): PlainItem | undefined {
  const { source_kind: kind } = row;
  const evidenceRevision = plainNumber(row.evidence_rev, 1) ?? revision;
  if ((kind !== "issue" && kind !== "pull") || evidenceRevision === undefined)
    return undefined;
  const lost = new Set<LostFact>();
  const prNumber = plainNumber(row.pr_number, 1);
  if (prNumber === null && row.pr_number !== null) lost.add("pr_number");
  const presence = members(row.presence, "presence", storedPresence);
  if (!presence.isWhole) lost.add("presence");
  const { partition, item, columns } = emptyRow(
    { partition: row.p, item: row.item },
    kind,
    prNumber,
  );
  const known: ItemRow = {
    ...{ partition, item, kind, prNumber, evidenceRevision, columns },
    families: members(row.family_revision, "family", storedFamily).found,
    presence: presence.found,
    unverified: true,
  };
  return { item: joined(row, known, lost), lost };
}
