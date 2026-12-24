import { isGcCandidatesRequest } from "@jig/protocol/contract";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import { callingEnrollment, granted } from "./leases.ts";

export function gcCandidateHandlers(
  context: IdentityContext,
): Record<"gc.candidates", HubHandler> {
  const { hub, now } = context;
  return {
    async "gc.candidates"(request) {
      const { message, signal } = request;
      if (!isGcCandidatesRequest(message))
        throw new RequestRefusal("invalid-request");
      const { enrollment, incarnation, authorityGeneration } =
        callingEnrollment(hub, request);
      const { hostId, grantRevision, role, scope } = enrollment;
      const { repo, maxItems, sinceAtMs = 0 } = message.payload;
      if (role !== "dispatcher" || !scope.repositories.includes(repo))
        throw new RequestRefusal("outside-scope");
      const serverTimeMs = now();
      const { value: candidates } = granted(
        await hub.gcCandidates(
          {
            hostId,
            boot: incarnation,
            authorityGeneration,
            grantRevision,
            nowMs: serverTimeMs,
          },
          repo,
          maxItems,
          sinceAtMs,
          AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
        ),
      );
      return reply(context, message, "gc.candidates", {
        repo,
        candidates,
        serverTimeMs,
      });
    },
  };
}
