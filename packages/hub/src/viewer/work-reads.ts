// Scope: the Work reads on the `feed` and `auth` listeners (OP-VIEW-04 and
// OP-VIEW-05), for whoever the listener has already verified.
import { createRecoveredWorkProjection } from "../adapters/viewer/recovered-work-projection.ts";
import type { BoundRepository } from "../adapters/viewer/recovered-work-projection.ts";
import type { ViewerProjection } from "../core/viewer/ports.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import type { HubHandler } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";

export interface WorkReadOptions {
  readonly hub: RecoveredHubStorage;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}

type Route = "work.list" | "work.show";
type Payload = Parameters<ViewerProjection[Route]>[0];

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

  const serve =
    (route: Route): HubHandler =>
    async (request) => {
      const { access } = sessionOf(request);
      const message = request.message as { id: string; payload: Payload };
      const read = projection[route] as ViewerProjection[Route];
      // The grant may have changed since the listener read it. Nothing else
      // runs between this check and the read.
      viewerValue(viewers.verifyAccess(access));
      const value = viewerValue<object>(
        await read(message.payload as never, {
          access,
          signal: request.signal,
        }),
      );
      const { scopeDigest, grantRevision, grantExpiresAtMs } = access;
      return {
        status: 200,
        message: {
          kind: route,
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: {
            ...value,
            scopeDigest,
            grantRevision,
            grantExpiresAtMs,
            serverTimeMs: now(),
          },
        },
      };
    };

  return { "work.list": serve("work.list"), "work.show": serve("work.show") };
}
