import {
  canReadHealthStall,
  type HealthStall,
  type HealthStallRequest,
} from "@jig/protocol/health-stall";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { checkAuthority } from "./recovery-authority.ts";

interface HealthStallOptions {
  readonly hub: Pick<RecoveredHubStorage, "ready">;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly now: () => number;
  readonly worst: () => HealthStall | null;
}

export function healthStallHandler({
  hub,
  viewers,
  now,
  worst,
}: HealthStallOptions): Readonly<Record<"health.stall", HubHandler>> {
  return {
    async "health.stall"(request) {
      const { access } = sessionOf(request);
      if (!canReadHealthStall(access))
        throw new RequestRefusal("outside-scope");
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const message = request.message as HealthStallRequest;
      const pause = worst();
      return {
        status: 200,
        message: {
          kind: "health.stall",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: {
            grantRevision: access.grantRevision,
            grantExpiresAtMs: access.grantExpiresAtMs,
            scopeDigest: access.scopeDigest,
            serverTimeMs: now(),
            worst: pause && {
              name: pause.name,
              milliseconds: pause.milliseconds,
              rows: pause.rows,
              bytes: pause.bytes,
            },
          },
        },
      };
    },
  };
}
