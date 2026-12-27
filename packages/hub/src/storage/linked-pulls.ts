// Scope: the pull requests that a forge says close an issue, as something that
// keeps new work on the issue from starting while one of them may still land.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
import { readUpToDate } from "./source-reads.ts";
import { sourceItemOf } from "./work-id.ts";

/** A pull request that keeps new work on an issue from starting. */
export interface LinkedPull {
  readonly partition: string;
  readonly target: string;
  /** The forge's id of the pull request's repository. */
  readonly repositoryId: string;
  readonly number: number;
  /** Whether the Hub read it after every change it heard of. When not, its
   * state may be out of date, and reading it again may free the issue. */
  readonly current: boolean;
}

/** The pull requests that keep new work on this issue from starting: each
 * that its forge says closes the issue and is open, or was not read since its
 * last change. A merged one is final, and a closed one read up to date can no
 * longer land. Only the forge's own closing references count; a link that a
 * person or a title states does not. */
export function linkedPullsInTheWay(
  tx: Queries,
  workId: string,
): readonly LinkedPull[] {
  const ref = workId.startsWith("issue:") ? sourceItemOf(workId) : undefined;
  if (!ref) return [];
  return tx
    .all<{
      partition: string;
      target: string;
      state: string | null;
      repo: string;
      number: number | bigint;
    }>(
      sql`SELECT e.p AS partition,e.item AS target,b.source_state AS state,
          b.repo AS repo,b.pr_number AS number
        FROM item_edge AS e
        JOIN source_item AS b ON b.p=e.p AND b.item=e.item AND b.source_kind='pull'
        WHERE e.peer_p=${ref.partition} AND e.peer=${ref.item} AND e.relation='closes'
          AND json_extract(e.assertion_source,'$[2]')='closing-references'
        ORDER BY b.repo,b.pr_number`,
    )
    .flatMap(({ partition, target, state, repo, number }) => {
      if (state === "merged") return [];
      const current = readUpToDate(tx, { partition, target });
      if (state === "closed" && current) return [];
      const pull = { partition, target, repositoryId: repo, current };
      return [{ ...pull, number: Number(number) }];
    });
}

/** Whether a pull request keeps new work on this issue from starting. */
export const linkedPullOpen = (tx: Queries, workId: string): boolean =>
  linkedPullsInTheWay(tx, workId).length > 0;
