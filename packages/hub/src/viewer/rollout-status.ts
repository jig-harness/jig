// Scope: the status of a rolling upgrade on the `feed` and `auth` listeners, for
// whoever the listener has already verified. A Hub that has no release key and
// no rollout refuses it, as one that never heard of it.
import { isRolloutStatusRequest } from "@jig/protocol/rolling-upgrade-viewer";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import type { RolloutOptions } from "../rollout/host-handlers.ts";
import { emptyStatus, statusOf } from "../rollout/status.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { checkAuthority } from "./recovery-authority.ts";

export interface RolloutStatusOptions {
  readonly hub: Pick<RecoveredHubStorage, "ready" | "rolloutSnapshot">;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly rollout: Pick<RolloutOptions, "hubDigest"> | undefined;
}

export function rolloutStatusHandler({
  hub,
  viewers,
  rollout,
}: RolloutStatusOptions): Readonly<Record<"rollout.status", HubHandler>> {
  return {
    async "rollout.status"(request) {
      const { access } = sessionOf(request);
      const { message } = request;
      if (!isRolloutStatusRequest(message))
        throw new RequestRefusal("invalid-request");
      await checkAuthority(hub, request.signal);
      // The grant may have changed since the listener read it.
      viewerValue(viewers.verifyAccess(access));
      const snapshot = hub.rolloutSnapshot();
      if (!snapshot && !rollout) throw new RequestRefusal("not-found");
      const visible =
        access.fleetScope === "all"
          ? undefined
          : new Set(access.visibleHostIds);
      return {
        status: 200,
        message: {
          kind: "rollout.status",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: snapshot
            ? statusOf(snapshot, visible)
            : emptyStatus(rollout?.hubDigest ?? "", true),
        },
      };
    },
  };
}
