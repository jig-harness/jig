// Scope: the reviews of pull requests that the Hub knew before it recorded any.
// Each is read once through its ordinary read, a few at a time.
import type { SourceTarget } from "../storage/index.ts";
import type { OnDefect } from "./defect.ts";
import { ENDS_PASS, type IssueLister } from "./issue-listing.ts";
import type { SourceRefresher } from "./refresh.ts";

/** How far back a merged pull request is still read. */
export const REVIEW_FILL_MS = 7 * 86_400_000;
/** The most pull requests of one repository that one pass reads. */
export const REVIEW_FILL_READS = 10;

/** Uses what deliveries and listings leave of the repository's budget. A pull
 * request whose review was read, whole or not, is not named again. */
export function createReviewFill(options: {
  readonly targets: (repositoryId: string) => readonly SourceTarget[];
  readonly refresher: Pick<SourceRefresher, "refresh">;
  readonly onDefect: OnDefect;
}): IssueLister {
  return {
    async list(repositoryId, signal) {
      let read = 0;
      for (const target of options
        .targets(repositoryId)
        .slice(0, REVIEW_FILL_READS)) {
        if (signal.aborted) break;
        const result = await options.refresher.refresh(target, signal);
        if (result.kind === "refused")
          options.onDefect({
            stage: "refresh",
            partition: target.partition,
            cause: result.code,
          });
        if (result.kind === "unread" && ENDS_PASS.includes(result.reason))
          return { read, holdUntilAtMs: result.holdUntilAtMs };
        read += 1;
      }
      return { read, holdUntilAtMs: null };
    },
  };
}
