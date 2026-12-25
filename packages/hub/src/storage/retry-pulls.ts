// Scope: which pull requests may finish an issue before its asked retry, and in
// which repository each is, so that a row tells its reader only of those that
// they may see.
import type { Queries } from "./connection.ts";
import { type LinkedPull, linkedPullsInTheWay } from "./linked-pulls.ts";
import { coveringPulls } from "./pull-takeover.ts";
import { sourceItemOf } from "./work-id.ts";

/** The repository of a pull request, as a row's reader is checked for it. */
export type PullPlace = Pick<LinkedPull, "partition" | "repositoryId">;

export interface RetryPulls {
  /** Each pull request that says it closes the issue and may still land. */
  readonly linked: readonly (PullPlace & Pick<LinkedPull, "current">)[];
  /** Each one that was taken over for the issue, unless it was given up. */
  readonly covering: readonly PullPlace[];
}

function placeOf(pullId: string): readonly PullPlace[] {
  const [, , repositoryId] = pullId.split(":");
  const ref = sourceItemOf(pullId);
  return ref && repositoryId
    ? [{ partition: ref.partition, repositoryId }]
    : [];
}

export const retryPulls = (db: Queries, workId: string): RetryPulls => ({
  linked: linkedPullsInTheWay(db, workId),
  covering: coveringPulls(db, workId).flatMap(placeOf),
});
