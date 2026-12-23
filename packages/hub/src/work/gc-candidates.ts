import { isGcCandidatesRequest } from "@jig/protocol/contract";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import { granted } from "./leases.ts";

export function gcCandidateHandlers(
  context: IdentityContext,
): Record<"gc.candidates", HubHandler> {
  const { hub, now } = context;
  return {
    async "gc.candidates"({ message, principal }) {
      if (!isGcCandidatesRequest(message))
        throw new RequestRefusal("invalid-request");
      if (principal.kind !== "host") throw new RequestRefusal("unauthorized");
      const found = hub.findCredential(principal.credentialId);
      if (!found?.live) throw new RequestRefusal("credential-revoked");
      const { hostId, grantRevision, role, scope } = found.enrollment;
      const { repo, maxItems, sinceAtMs = 0 } = message.payload;
      if (role !== "dispatcher" || !scope.repositories.includes(repo))
        throw new RequestRefusal("outside-scope");
      const serverTimeMs = now();
      const { value: candidates } = granted(
        hub.gcCandidates(
          {
            hostId,
            boot: principal.incarnation,
            authorityGeneration: principal.authorityGeneration,
            grantRevision,
            nowMs: serverTimeMs,
          },
          repo,
          maxItems,
          sinceAtMs,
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
