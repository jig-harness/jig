// Scope: what a dispatcher that claims a Jira issue asks its Hub, and tells it.
// The storage checks its lease and grant again: a dispatcher can stop the
// project of an issue it was given, and can never start one.
import {
  isJiraFactsRequest,
  isJiraStopRequest,
  type JiraFactsRequest,
  type JiraStopRequest,
} from "@jig/protocol/jira-claim";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import { callingDispatcher, requestRefusal } from "./handlers.ts";

export function jiraClaimHandlers(
  context: IdentityContext,
): Record<"jira-claim.facts" | "jira-claim.stop", HubHandler> {
  const { hub } = context;
  const reporter = (
    request: HubRequest,
    { payload }: JiraFactsRequest | JiraStopRequest,
  ) => {
    const { workId, attempt, leaseId } = payload;
    const { host } = callingDispatcher(context, request);
    return { ...host, workId, attempt, leaseId };
  };
  const stopped = ({ payload }: JiraFactsRequest | JiraStopRequest) =>
    hub.jiraProjectStopped(payload.workId, hub.fence.recoveryEpoch);
  return {
    "jira-claim.facts"(request) {
      const { message } = request;
      if (!isJiraFactsRequest(message))
        throw new RequestRefusal("invalid-request");
      const facts = hub.jiraClaimFacts(
        reporter(request, message),
        message.payload.leaseIds,
      );
      if (!facts.ok) throw requestRefusal(facts.code);
      return reply(context, message, "jira-claim.facts", {
        ...facts.value,
        stopped: stopped(message),
      });
    },
    async "jira-claim.stop"(request) {
      const { message } = request;
      if (!isJiraStopRequest(message))
        throw new RequestRefusal("invalid-request");
      const noted = await hub.noteJiraEvidence({
        ...reporter(request, message),
        evidence: message.payload.evidence,
      });
      if (!noted.ok) throw requestRefusal(noted.code);
      return reply(context, message, "jira-claim.stop", {
        stopped: stopped(message),
      });
    },
  };
}
