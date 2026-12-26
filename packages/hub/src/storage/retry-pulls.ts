// Scope: which pull requests may finish an issue before its asked retry, and in
// which repository each is, so that a row tells its reader only of those that
// they may see.
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";
import { type LinkedPull, linkedPullsInTheWay } from "./linked-pulls.ts";
import { mergesBeforeRetry } from "./merged-rest.ts";
import { managedPulls } from "./publication.ts";
import { coveringPulls } from "./pull-takeover.ts";
import { sourceItemOf } from "./work-id.ts";

/** The repository of a pull request, as a row's reader is checked for it. */
export type PullPlace = Pick<LinkedPull, "partition" | "repositoryId">;

export interface RetryPulls {
  /** Each pull request that says it closes the issue and may still land. */
  readonly linked: readonly (PullPlace & Pick<LinkedPull, "current">)[];
  /** Each one that was taken over for the issue, unless it was given up, and
   * each merged one that an attempt opened or that the retry waits for. */
  readonly covering: readonly PullPlace[];
}

function placeOf(pullId: string): readonly PullPlace[] {
  const [, , repositoryId] = pullId.split(":");
  const ref = sourceItemOf(pullId);
  return ref && repositoryId
    ? [{ partition: ref.partition, repositoryId }]
    : [];
}

/** The merged pull requests that the Hub looks after for this issue. Only a
 * trusted read proves a merge, as for the retry itself (`retry.ts`). */
function mergedPulls(db: Queries, workId: string): readonly string[] {
  const issue = sourceItemOf(workId);
  return (issue ? managedPulls(db, issue) : [])
    .map(({ pullId }) => pullId)
    .filter((pullId) => {
      const ref = sourceItemOf(pullId);
      return (
        ref &&
        first(
          db,
          sql`SELECT 1 FROM source_item WHERE p=${ref.partition} AND item=${ref.item}
            AND source_state='merged'
            AND json_extract(family_revision,'$.state.trust')='trusted'`,
        )
      );
    });
}

export const retryPulls = (
  db: Queries,
  workId: string,
  nowMs: number,
): RetryPulls => ({
  linked: linkedPullsInTheWay(db, workId),
  covering: [
    ...coveringPulls(db, workId),
    ...mergedPulls(db, workId),
    ...mergesBeforeRetry(db, workId, nowMs),
  ].flatMap(placeOf),
});
