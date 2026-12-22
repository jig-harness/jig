// Scope: the pull requests that a forge says close an issue, as something that
// keeps new work on the issue from starting while one of them may still land.
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";
import { latestEvent } from "./source-events.ts";
import {
  CLOSED_BY_REFERENCES,
  CLOSING_REFERENCES,
  type SourceItemRef,
  type SourceTarget,
} from "./source-model.ts";
import { confirmedAt, openGap, readUpToDate } from "./source-reads.ts";
import { sourceItemOf } from "./work-id.ts";

const issueOf = (workId: string): SourceItemRef | undefined =>
  workId.startsWith("issue:") ? sourceItemOf(workId) : undefined;

interface LinkedPull extends SourceTarget {
  /** Null when the Hub keeps no row of the pull. */
  readonly state: string | null;
}

/** Whether a pull request that its forge says closes this issue is open, or
 * was not read since its last change. A merged one is final, and a closed one
 * read up to date can no longer land. Only the forge's own closing references
 * count; a link that a person or a title states does not. */
export function linkedPullOpen(tx: Queries, workId: string): boolean {
  const ref = issueOf(workId);
  if (!ref) return false;
  // A pull whose only read broke off has links and no row.
  return tx
    .all<LinkedPull>(
      sql`SELECT e.p AS partition,e.item AS target,b.source_state AS state
        FROM item_edge AS e
        LEFT JOIN source_item AS b ON b.p=e.p AND b.item=e.item
        WHERE e.peer_p=${ref.partition} AND e.peer=${ref.item} AND e.relation='closes'
          AND json_extract(e.assertion_source,'$[2]')=${CLOSING_REFERENCES}`,
    )
    .some(
      ({ state, ...pull }) =>
        state !== "merged" && (state !== "closed" || !readUpToDate(tx, pull)),
    );
}

/** Whether the closing references of some pull of the same forge could not be
 * read, later than this issue was. Only the issue's own list can then tell
 * whether that pull closes it, so the issue must be read again. */
export function closersUnseen(
  db: Queries,
  { partition, item }: SourceItemRef,
): boolean {
  const [kind, forgeId] = partition.split(/:(.*)/s);
  if (kind !== "tracker") return false;
  const readAtMs = confirmedAt(db, { partition, target: item });
  return !!first(
    db,
    sql`SELECT 1 FROM partition_head AS h CROSS JOIN event_record AS e
      LEFT JOIN source_item AS b ON b.p=e.p AND b.item=e.entity
      WHERE h.p>='repo:' AND h.p<'repo;' AND json_extract(substr(h.p,6),'$[0]')=${forgeId}
        AND e.p=h.p AND e.occurred_ms>${readAtMs} AND ${openGap("e")}
        AND json_extract(e.body,'$.closingHiddenAtMs')>${readAtMs}
        AND b.source_state IS NOT 'merged' LIMIT 1`,
  );
}

/** Whether the pull's own whole and newest read settles which issues it closes,
 * so that an older list of an issue no longer counts. */
const speaksForItself = (tx: Queries, pull: SourceTarget): boolean =>
  readUpToDate(tx, pull) &&
  latestEvent(tx, pull.partition, "trusted-confirmation", pull.target)?.body
    .coverage === "complete";

/** Why an issue must not start by its own list of the pulls that close it:
 * that list is too old to count, or names an open pull whose own closing
 * references the Hub could not read. */
export function closersObstacle(
  tx: Queries,
  workId: string,
): "stale-evidence" | "pull-open" | undefined {
  const ref = issueOf(workId);
  if (!ref) return undefined;
  if (closersUnseen(tx, ref)) return "stale-evidence";
  return tx
    .all<LinkedPull>(
      sql`SELECT e.peer_p AS partition,e.peer AS target,b.source_state AS state
        FROM item_edge AS e
        LEFT JOIN source_item AS b ON b.p=e.peer_p AND b.item=e.peer
        WHERE e.p=${ref.partition} AND e.item=${ref.item} AND e.relation='links'
          AND json_extract(e.assertion_source,'$[2]')=${CLOSED_BY_REFERENCES}`,
    )
    .some(
      ({ state, ...pull }) => state !== "merged" && !speaksForItself(tx, pull),
    )
    ? "pull-open"
    : undefined;
}
