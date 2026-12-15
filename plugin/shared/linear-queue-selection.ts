/**
 * What a Linear queue read selects of each issue, kept in one place for the
 * two readers that must select the same: the tracker adapter's native queue
 * read (`skills/do-item/scripts/lib/tracker/linear-queue.ts`) and the hub's
 * copy of that queue (`hub/core/world-linear.ts`), which a host takes apart
 * with the adapter's own parser. A field added here reaches both at once.
 *
 * Portable: the hub's core imports it, so it uses no runtime module
 * (`scripts/check-portability.ts`).
 */

/** The state categories of an issue that is finished one way or another. */
export const CLOSED_STATE_TYPES = [
  "completed",
  "canceled",
  "duplicate",
] as const;

/**
 * The issues one queue page holds, kept so one page stays under Linear's
 * complexity limit for a single query (10,000 points): by Linear's
 * documented rule (0.1 a property, 1 an object, a connection multiplying
 * its nodes' cost by its page size), 25 issues, each with its labels, up to
 * 20 relations each way and its parent, price at about 9,000, the bound the
 * page size keeps under that limit. What a page spends from the hourly
 * budget is far less: Linear's `x-complexity` answer measured 203 points for
 * a page of 25 and 203 for a page of 2, so a page costs about 200 points
 * whatever its size, and what grows with a queue is its requests, one a
 * page.
 */
export const QUEUE_PAGE = 25;

/** The relations a queue node reads in each direction; an issue with more is read with `listRelations`. */
const RELATION_PAGE = 20;

/** The size field the dispatcher's native queue read selects beside the pool fields. */
export const NATIVE_EXTRA = "estimate";

const RELATED = "identifier state { type }";

/**
 * What a pool reads of each issue: its open children read one deep, as a
 * flag, and `extra` (the estimate, where size is kept in it).
 */
export const poolFields = (extra: string) => `
  identifier title url priority ${extra.trim()} createdAt updatedAt completedAt canceledAt
  state { id name type }
  assignee { id name }
  labels(first: 100) { pageInfo { hasNextPage } nodes { name } }
  allChildren: children(first: 1) { nodes { id identifier } }
  children(first: 1, filter: { state: { type: { nin: ${JSON.stringify(CLOSED_STATE_TYPES)} } } }) {
    pageInfo { hasNextPage }
    nodes { id identifier }
  }
`;

/**
 * One queue node: the pool fields, its relations both ways with the other
 * issue's state, and its parent with its description and own parent's key.
 */
export function queueNodeFields(extra: string): string {
  const fields = poolFields(extra);
  return `
      ${fields}
      relations(first: ${RELATION_PAGE}) { pageInfo { hasNextPage } nodes { type relatedIssue { ${RELATED} } } }
      inverseRelations(first: ${RELATION_PAGE}) { pageInfo { hasNextPage } nodes { type issue { ${RELATED} } } }
      parent { ${fields} description parent { identifier } }`;
}

const createdAtOf = (node: unknown): string => {
  const value =
    typeof node === "object" && node !== null
      ? (node as Record<string, unknown>).createdAt
      : undefined;
  return typeof value === "string" ? value : "";
};

const identifierOf = (node: unknown): string => {
  const value =
    typeof node === "object" && node !== null
      ? (node as Record<string, unknown>).identifier
      : undefined;
  return typeof value === "string" ? value : "";
};

/**
 * Queue nodes in the order every queue read answers them: newest first by
 * creation time, as Linear lists issues when a query names no order, then
 * by key, so issues created in the same millisecond keep one order. The
 * served walk visits its roots in this order, so the direct read and the
 * hub's copy hand it the same sequence.
 */
export function inQueueOrder<T>(nodes: readonly T[]): T[] {
  return [...nodes].sort((left, right) => {
    const created = createdAtOf(right).localeCompare(createdAtOf(left));
    return created !== 0
      ? created
      : identifierOf(left).localeCompare(identifierOf(right));
  });
}
