// Scope: the viewer read for one pull request's review rounds (`work.rounds`).
// Reads directly from the Hub's measurement store under the viewer's current
// grant, preserving measured (including zero), absent, withheld, and withdrawn
// states so unread rounds stay gaps and narrowed grants withhold at once.
import type { WorkRoundsRequest } from "@jig/protocol/work-rounds";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { viewerSubject } from "../storage/viewers.ts";
import { checkAuthority } from "./recovery-authority.ts";

export interface WorkRoundsOptions {
  readonly hub: Pick<RecoveredHubStorage, "ready" | "workRounds">;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}

export function workRoundsHandler({
  hub,
  viewers,
  repositories,
  now,
}: WorkRoundsOptions): Readonly<Record<"work.rounds", HubHandler>> {
  return {
    async "work.rounds"(request) {
      const { access } = sessionOf(request);
      const message = request.message as WorkRoundsRequest;
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const allowed = new Set(access.repositories.map((r) => r.toLowerCase()));
      const scoped = repositories.filter((repo) =>
        allowed.has(repo.repoId.toLowerCase()),
      );
      const reader = {
        subject: viewerSubject(access.principalId),
        grantRevision: access.grantRevision,
        repositories: scoped,
      };
      const answer = hub.workRounds(reader, message.payload.workId);
      if (!answer.ok) {
        if (answer.code === "not-found")
          throw new RequestRefusal("not-found", 404);
        if (answer.code === "outside-scope")
          throw new RequestRefusal("outside-scope", 403);
        throw new RequestRefusal("unauthorized", 401);
      }
      return {
        status: 200,
        message: {
          kind: "work.rounds",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: {
            grantRevision: access.grantRevision,
            grantExpiresAtMs: access.grantExpiresAtMs,
            scopeDigest: access.scopeDigest,
            serverTimeMs: now(),
            workId: answer.workId,
            prNumber: answer.prNumber,
            covers: [...answer.covers],
            totalRounds: answer.totalRounds,
            truncated: answer.truncated,
            keptFromMs: answer.keptFromMs,
            rounds: answer.rounds.map(({ readLater, ...round }) => ({
              ...round,
              ...(readLater && request.roundReads ? { readLater } : {}),
            })),
          },
        },
      };
    },
  };
}
