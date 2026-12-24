// Scope: the requests by which a viewer retries, holds, stops and releases work
// (OP-VIEW-09 to OP-VIEW-12). A host learns of a hold or a stop when it next
// renews its lease, and nothing it still reports can be published.
import {
  createRecoveredViewerWorkStore,
  type RecoveredViewerWorkOptions,
} from "../adapters/viewer/recovered-work-store.ts";
import {
  createWorkRequests,
  type WorkRequest,
} from "../core/viewer/work-requests.ts";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import type { HubHandler } from "../server/types.ts";
import { asksOneMoreRound } from "../storage/index.ts";
import type { MergeOptions } from "./merge-handlers.ts";

export type RepositoryOfWork = (workId: string) => string | undefined;

export function controlHandlers(
  context: IdentityContext,
  { verifyAccess }: Pick<ViewerSessions, "verifyAccess">,
  repositoryOf: RepositoryOfWork,
  readAgain?: MergeOptions["looked"],
  pullReader?: RecoveredViewerWorkOptions["pullReader"],
): Record<WorkRequest["kind"], HubHandler> {
  const requests = createWorkRequests(
    createRecoveredViewerWorkStore({
      storage: context.hub,
      verifyAccess,
      repositoryOf,
      pullReader,
    }),
  );
  /** One more round rests on what GitHub shows now, not on the next poll. */
  function readForRound({ kind, payload }: WorkRequest) {
    if (kind !== "work.retry" || !asksOneMoreRound(payload.expectedInboxId))
      return;
    const repoId = repositoryOf(payload.workId);
    const pull = Number(payload.workId.split(":").at(-1));
    if (repoId && pull) readAgain?.(repoId, pull, true);
  }
  const record: HubHandler = async (request) => {
    const { access } = sessionOf(request);
    const message = request.message as WorkRequest;
    const receipt = viewerValue(
      await requests.record(access, message, request.signal),
    );
    readForRound(message);
    return reply(context, message, "request.recorded", {
      ...receipt,
      grantRevision: access.grantRevision,
      grantExpiresAtMs: access.grantExpiresAtMs,
      serverTimeMs: context.now(),
    });
  };
  return {
    "work.retry": record,
    "work.hold": record,
    "work.stop": record,
    "work.release": record,
  };
}
