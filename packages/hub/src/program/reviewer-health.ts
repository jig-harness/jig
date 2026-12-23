import type { ViewerHealthSummary } from "@jig/protocol/contract";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { GITHUB_FORGE } from "./sources-config.ts";

export function reviewerHealthFor(
  storage: Pick<RecoveredHubStorage, "reviewerHealth">,
  repositories: readonly BoundRepository[],
) {
  return (
    visible?: readonly string[],
  ): NonNullable<ViewerHealthSummary["reviewers"]> => {
    const allowed = visible && new Set(visible);
    return repositories.flatMap(({ repoId, repositoryId }) => {
      if (allowed && !allowed.has(repositoryId)) return [];
      const reading = storage.reviewerHealth(GITHUB_FORGE, repositoryId);
      if (!reading) return [];
      const {
        reviewer,
        waitingHeads,
        lastReportAtMs,
        silentSinceMs,
        recoveredAtMs,
      } = reading;
      return [
        {
          repo: repoId,
          reviewer,
          waitingHeads,
          lastReportAtMs,
          silentSinceMs,
          recoveredAtMs,
        },
      ];
    });
  };
}

export function reviewerHealthSummary(
  rows: NonNullable<ViewerHealthSummary["reviewers"]>,
) {
  const max = 64;
  const reviewers = [...rows]
    .sort(
      (a, b) =>
        Number(b.silentSinceMs !== null) - Number(a.silentSinceMs !== null),
    )
    .slice(0, max);
  return {
    reviewers,
    ...(rows.length > max ? { reviewersOmitted: rows.length - max } : {}),
  };
}
