// Scope: what an enrolled host reports of its attempt (OP-HOST-07): the patch
// it proposes, the tokens it used and how the attempt ended. The report is
// taken from the host that was granted the attempt even after a restart.
import { isWorkResultRequest } from "@jig/protocol/contract";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { Decision } from "../storage/connection.ts";
import { questionFits } from "../storage/question-record.ts";

function refusal({ code }: Extract<Decision, { ok: false }>): RequestRefusal {
  switch (code) {
    case "busy":
      return new RequestRefusal("hub-busy", 1_000);
    case "stale-evidence":
      return new RequestRefusal("stale-revision");
    case "not-found":
    case "outside-scope":
    case "key-reused":
    case "lease-lost":
    case "grant-stale":
      return new RequestRefusal(code);
    default:
      return new RequestRefusal("recovery-paused", 2_000);
  }
}

export function resultHandlers(
  context: IdentityContext,
): Record<"work.result", HubHandler> {
  const { hub, now, agentQuestions, dashboardApprovalHosts = [] } = context;
  return {
    async "work.result"({ principal, message }) {
      if (!isWorkResultRequest(message))
        throw new RequestRefusal("invalid-request");
      if (principal.kind !== "host") throw new RequestRefusal("unauthorized");
      const found = hub.findCredential(principal.credentialId);
      if (!found?.live) throw new RequestRefusal("credential-revoked");
      const { payload } = message;
      if (
        payload.usage?.tokenBreakdown.some(
          ({ startedAtMs, endedAtMs }) => endedAtMs < startedAtMs,
        ) ||
        ("question" in payload && !questionFits(payload.question))
      )
        throw new RequestRefusal("invalid-request");
      const recorded = await hub.recordWorkResult({
        hostId: found.enrollment.hostId,
        authorityGeneration: principal.authorityGeneration,
        nowMs: now(),
        id: message.id,
        result: payload,
        verifiedHosts: agentQuestions ? dashboardApprovalHosts : [],
      });
      if (!recorded.ok) throw refusal(recorded);
      return reply(context, message, "work.result.recorded", recorded.value);
    },
  };
}
