// Scope: the Work reads on the `feed` and `auth` listeners (OP-VIEW-04 and
// OP-VIEW-05), for whoever the listener has already verified.
import type { WorkListRequest, WorkShowRequest } from "@jig/protocol/contract";
import { createRecoveredWorkProjection } from "../adapters/viewer/recovered-work-projection.ts";
import type { BoundRepository } from "../adapters/viewer/recovered-work-projection.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubReply, HubRequest } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";

export interface WorkReadOptions {
  readonly hub: RecoveredHubStorage;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}

type Route = "work.list" | "work.show";

export function workReadHandlers({
  hub,
  viewers,
  repositories,
  now,
}: WorkReadOptions): Readonly<Record<Route, HubHandler>> {
  const projection = createRecoveredWorkProjection({
    storage: hub,
    repositories,
    now,
  });

  async function checkAuthority(signal: AbortSignal) {
    if (!(await hub.ready())) throw new RequestRefusal("recovery-paused");
    signal.throwIfAborted();
  }

  /** The grant may have changed since the listener read it. Nothing else runs
   * between this check and the read. The catalog gives each read its own code
   * for that. */
  function context(
    { signal }: HubRequest,
    access: ViewerAccess,
    changed: "grant-changed" | "grant-stale",
  ) {
    const current = viewers.verifyAccess(access);
    viewerValue(
      !current.ok && current.code === "grant-changed"
        ? { ...current, code: changed }
        : current,
    );
    return { access, signal };
  }

  const answer = (
    kind: Route,
    { id }: { readonly id: string },
    value: object,
    { scopeDigest, grantRevision, grantExpiresAtMs }: ViewerAccess,
  ): HubReply => ({
    status: 200,
    message: {
      kind,
      v: 1,
      id: crypto.randomUUID(),
      replyTo: id,
      payload: {
        ...value,
        scopeDigest,
        grantRevision,
        grantExpiresAtMs,
        serverTimeMs: now(),
      },
    },
  });

  return {
    async "work.list"(request) {
      const { access } = sessionOf(request);
      const message = request.message as WorkListRequest;
      await checkAuthority(request.signal);
      const read = projection["work.list"](
        message.payload,
        context(request, access, "grant-changed"),
      );
      return answer("work.list", message, viewerValue(await read), access);
    },
    async "work.show"(request) {
      const { access } = sessionOf(request);
      const message = request.message as WorkShowRequest;
      await checkAuthority(request.signal);
      const read = projection["work.show"](
        message.payload,
        context(request, access, "grant-stale"),
      );
      return answer("work.show", message, viewerValue(await read), access);
    },
  };
}
