// Scope: the status of a rolling upgrade on the `feed` and `auth` listeners, for
// whoever the listener has already verified. A Hub that has no release key and
// no rollout refuses it, as one that never heard of it.
import { readableWork } from "../adapters/viewer/host-capacity.ts";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import { hostAccess } from "../core/viewer/access.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import type { RolloutStatusRequest } from "@jig/protocol/rolling-upgrade-viewer";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import type { RolloutOptions } from "../rollout/host-handlers.ts";
import {
  emptyStatus,
  type RolloutSnapshot,
  statusOf,
} from "../rollout/status.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { checkAuthority } from "./recovery-authority.ts";

export interface RolloutStatusOptions {
  readonly hub: Pick<
    RecoveredHubStorage,
    "ready" | "rolloutSnapshot" | "workItem"
  >;
  readonly repositories: readonly BoundRepository[];
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly rollout: Pick<RolloutOptions, "hubDigest"> | undefined;
}

export function rolloutStatusHandler({
  hub,
  viewers,
  repositories,
  rollout,
}: RolloutStatusOptions): Readonly<Record<"rollout.status", HubHandler>> {
  /** The machines that a viewer of part of the fleet sees, each with how much of
   * its open work this viewer may read, counted as for the whole fleet. */
  const openByHost = (viewer: ViewerAccess, { fleet }: RolloutSnapshot) =>
    new Map(
      fleet.flatMap(({ enrollment: { hostId }, openWork }) => {
        const access = hostAccess(viewer, hostId);
        if (!access) return [];
        const isReadable = readableWork(hub, repositories, access);
        const open = openWork.filter((work_id) => isReadable({ work_id }));
        return [[hostId, open.length] as const];
      }),
    );

  return {
    async "rollout.status"(request) {
      const { access } = sessionOf(request);
      const message = request.message as RolloutStatusRequest;
      await checkAuthority(hub, request.signal);
      // The grant may have changed since the listener read it.
      viewerValue(viewers.verifyAccess(access));
      const snapshot = hub.rolloutSnapshot();
      if (!snapshot && !rollout) throw new RequestRefusal("not-found");
      const visible =
        access.fleetScope === "all" || !snapshot
          ? undefined
          : openByHost(access, snapshot);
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
