// Scope: poll the pulls opened by this Hub through the same intake as a delivery.
import type { SourceTarget } from "../storage/index.ts";
import type { OnDefect } from "./defect.ts";
import { PULL_BATCH_SIZE } from "./github-pull-batch.ts";
import type { GithubReader } from "./github-reader.ts";
import { ENDS_PASS, type IssueLister } from "./issue-listing.ts";
import type { SourceRefresher } from "./refresh.ts";

/** Refresh the pulls opened by this Hub through the same intake as a delivery. */
export function createPullLister(options: {
  readonly targets: (repositoryId: string) => readonly SourceTarget[];
  readonly refresher: Pick<SourceRefresher, "refreshBatch">;
  readonly reader: Pick<GithubReader, "readPulls">;
  readonly onDefect: OnDefect;
}): IssueLister {
  const { reader, refresher } = options;
  return {
    async list(repositoryId, signal) {
      const targets = options.targets(repositoryId);
      let read = 0;
      for (
        let index = 0;
        index < targets.length && !signal.aborted;
        index += PULL_BATCH_SIZE
      ) {
        const batch = targets.slice(index, index + PULL_BATCH_SIZE);
        const first = batch[0];
        if (!first) break;
        const results = await refresher.refreshBatch(batch, (idle) =>
          reader.readPulls(repositoryId, idle, signal),
        );
        for (const result of results) {
          if (result.kind === "refused")
            options.onDefect({
              stage: "refresh",
              partition: first.partition,
              cause: result.code,
            });
          if (result.kind === "unread" && ENDS_PASS.includes(result.reason))
            return { read, holdUntilAtMs: result.holdUntilAtMs };
          read += 1;
        }
      }
      return { read, holdUntilAtMs: null };
    },
  };
}
