// Scope: what an enrolled host says of itself between attempts (OP-HOST-03):
// its slots, and the runners it passes over because their account has reached
// its limit or their sign-in failed. A viewer reads that beside offered work.
import { isHostStatusRequest } from "@jig/protocol/contract";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";

export function hostStatusHandlers(
  context: IdentityContext,
): Record<"host.status", HubHandler> {
  const { hub, now } = context;
  return {
    async "host.status"({ principal, message }) {
      if (!isHostStatusRequest(message))
        throw new RequestRefusal("invalid-request");
      if (principal.kind !== "host") throw new RequestRefusal("unauthorized");
      const found = hub.findCredential(principal.credentialId);
      if (!found?.live) throw new RequestRefusal("credential-revoked");
      const { hostId, boot, grantRevision } = found.enrollment;
      if (boot !== principal.incarnation)
        throw new RequestRefusal("incarnation-fenced");
      const host = { hostId, boot, grantRevision, nowMs: now() };
      const recorded = await hub.recordHostStatus(host, message);
      if (!recorded.ok)
        switch (recorded.code) {
          case "busy":
            throw new RequestRefusal("hub-busy", 1_000);
          case "grant-unavailable":
            throw new RequestRefusal("grant-stale");
          case "stale-revision":
            throw new RequestRefusal(recorded.code);
          default:
            throw new RequestRefusal("recovery-paused", 2_000);
        }
      return reply(context, message, "host.status.recorded", {
        acceptedSampleSeq: message.payload.hostSampleSeq,
        serverTimeMs: now(),
      });
    },
  };
}
