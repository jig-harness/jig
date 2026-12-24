import { repositoriesWith } from "../core/viewer/access.ts";
import type { WorkDiffRequest } from "@jig/protocol/work-diff";
import type { PullDiffReader } from "../adapters/sources/pull-diff.ts";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import { GITHUB_FORGE } from "../program/sources-config.ts";
import type { RecoveredHubStorage, SourceItemView } from "../storage/index.ts";
import { repoPartition } from "../storage/records.ts";
import { checkAuthority } from "./recovery-authority.ts";

interface WorkDiffOptions {
  readonly hub: Pick<RecoveredHubStorage, "ready" | "workItem">;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
  readonly workDiff?: PullDiffReader | undefined;
}

function githubPull(item: SourceItemView | undefined) {
  if (
    item?.kind !== "pull" ||
    !item.repositoryId ||
    !item.prNumber ||
    item.partition !== repoPartition(GITHUB_FORGE, item.repositoryId)
  ) {
    throw new RequestRefusal("not-found");
  }
  return { repositoryId: item.repositoryId, prNumber: item.prNumber };
}

export function workDiffHandler({
  hub,
  viewers,
  repositories,
  now,
  workDiff,
}: WorkDiffOptions): Readonly<Record<"work.diff", HubHandler>> {
  return {
    async "work.diff"(request) {
      const { access } = sessionOf(request);
      const message = request.message as WorkDiffRequest;
      const { workId } = message.payload;
      const { signal } = request;
      await checkAuthority(hub, signal);
      viewerValue(viewers.verifyAccess(access));
      const readable = repositoriesWith(access, "work.read");
      const allowed = repositories
        .filter(({ repoId }) => readable.includes(repoId))
        .map(({ repositoryId }) => repositoryId);
      const target = githubPull(hub.workItem(workId, allowed)?.item);
      const diff = await workDiff?.(target, signal);
      // The forge can be slow. Recheck the grant and the visibility of the
      // stored item before any part of its diff leaves the Hub.
      await checkAuthority(hub, signal);
      viewerValue(viewers.verifyAccess(access));
      const current = githubPull(hub.workItem(workId, allowed)?.item);
      if (
        current.repositoryId !== target.repositoryId ||
        current.prNumber !== target.prNumber
      )
        throw new RequestRefusal("not-found");
      return {
        status: 200,
        message: {
          kind: "work.diff",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: {
            scopeDigest: access.scopeDigest,
            grantRevision: access.grantRevision,
            grantExpiresAtMs: access.grantExpiresAtMs,
            serverTimeMs: now(),
            ...(diff ?? { files: null, truncated: false }),
          },
        },
      };
    },
  };
}
