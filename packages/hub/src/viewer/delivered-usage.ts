// Scope: the viewer read for what a delivered change used in inference
// (`health.deliveries`), over the last 7 or 14 days, under the viewer's current
// grant. A change resting on work outside the grant is withheld, never shown
// with a smaller count. The read goes over every merge of those days, so it
// gives way to other requests between them.
import type { HealthDeliveriesRequest } from "@jig/protocol/delivered-usage";
import { totalsReader } from "../adapters/viewer/measurement-reader.ts";
import {
  type BoundRepository,
  repositoryScope,
} from "../adapters/viewer/work-rows.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { sliceWorkRead } from "../storage/work-read-rows.ts";
import { checkAuthority } from "./recovery-authority.ts";

export interface DeliveredUsageOptions {
  readonly hub: Pick<
    RecoveredHubStorage,
    "ready" | "readViewer" | "workLeftSince" | "feedPurgeChanged"
  >;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}

export function deliveredUsageHandler({
  hub,
  viewers,
  repositories,
  now,
}: DeliveredUsageOptions): Readonly<Record<"health.deliveries", HubHandler>> {
  return {
    async "health.deliveries"(request) {
      const { access } = sessionOf(request);
      const message = request.message as HealthDeliveriesRequest;
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const reader = totalsReader(access, repositories);
      const { days } = message.payload;
      const read = reader.repositories.map(({ repositoryId }) => repositoryId);
      const { position, answer } = await hub.readViewer(
        now,
        async (storage, turn) => ({
          position: storage.feedPosition(now(), read),
          answer: await sliceWorkRead(
            storage.deliveredUsage(reader, days),
            turn,
          ),
        }),
        request.signal,
      );
      // Access can end and a record can go while the read gives way.
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      if (
        hub.workLeftSince(
          position.serial,
          repositoryScope(reader.repositories),
        ) ||
        hub.feedPurgeChanged(position, read)
      )
        throw new RequestRefusal("hub-busy");
      if (!answer.ok) throw new RequestRefusal(answer.code);
      return {
        status: 200,
        message: {
          kind: "health.deliveries",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: {
            grantRevision: access.grantRevision,
            grantExpiresAtMs: access.grantExpiresAtMs,
            scopeDigest: access.scopeDigest,
            serverTimeMs: now(),
            days,
            covers: [...answer.covers],
            withheld: answer.withheld,
            beyondKept: answer.beyondKept,
            stages: [...answer.stages],
            recent: [...answer.recent],
          },
        },
      };
    },
  };
}
