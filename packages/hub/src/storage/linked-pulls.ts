// Scope: the pull requests that a forge says close an issue, as something that
// keeps new work on the issue from starting while one of them may still land.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
import { readUpToDate } from "./source-reads.ts";
import { sourceItemOf } from "./work-id.ts";

/** Whether a pull request that its forge says closes this issue is open, or
 * was not read since its last change. A merged one is final, and a closed one
 * read up to date can no longer land. Only the forge's own closing references
 * count; a link that a person or a title states does not. */
export function linkedPullOpen(tx: Queries, workId: string): boolean {
  const ref = workId.startsWith("issue:") ? sourceItemOf(workId) : undefined;
  if (!ref) return false;
  return tx
    .all<{ partition: string; target: string; state: string | null }>(
      sql`SELECT e.p AS partition,e.item AS target,b.source_state AS state
        FROM item_edge AS e
        JOIN source_item AS b ON b.p=e.p AND b.item=e.item AND b.source_kind='pull'
        WHERE e.peer_p=${ref.partition} AND e.peer=${ref.item} AND e.relation='closes'
          AND json_extract(e.assertion_source,'$[2]')='closing-references'`,
    )
    .some(
      ({ state, ...pull }) =>
        state !== "merged" && (state !== "closed" || !readUpToDate(tx, pull)),
    );
}
