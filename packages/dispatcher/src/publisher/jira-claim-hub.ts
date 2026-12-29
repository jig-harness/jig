// Scope: what the claim of a Jira issue asks the Hub, and tells it. Neither
// call throws: without an answer the claim ends without an agent, also with a
// Hub of an earlier release, which refuses both.
import {
  isJiraFactsReply,
  isJiraStopReply,
  isLeaseId,
  JIRA_FACTS_PATH,
  JIRA_STOP_PATH,
  type JiraEvidence,
  type JiraFactsReply,
  type JiraFactsRequest,
  MAX_ASKED_LEASES,
} from "@jig/protocol/jira-claim";
import {
  type HostSigner,
  type HubClient,
  randomId,
} from "@jig/protocol/hub-client";
import { swallow } from "../../../../plugin/shared/errors.ts";

/** The lease of the issue that is being claimed. */
export type ClaimedIssue = Omit<JiraFactsRequest["payload"], "leaseIds">;

export interface JiraClaimHub {
  /** What the Hub knows of these leases, which came out of markers. Undefined
   * without an answer about every one: then nothing is proved. */
  facts(
    issue: ClaimedIssue,
    leaseIds: readonly string[],
  ): Promise<JiraFactsReply["payload"] | undefined>;
  /** Whether the Hub took the evidence in. If not, tell it again. */
  tell(issue: ClaimedIssue, evidence: JiraEvidence): Promise<boolean>;
}

/** `signer` is asked for each request, because a rotation replaces the key. */
export function jiraClaimHub(
  client: Pick<HubClient, "signed">,
  signer: () => HostSigner,
): JiraClaimHub {
  const factsOf = async (issue: ClaimedIssue, leaseIds: readonly string[]) => {
    const message = { kind: "jira-claim.facts", v: 1, id: randomId() };
    const { payload } = await client.signed(
      JIRA_FACTS_PATH,
      Object.assign(message, { payload: { ...issue, leaseIds } }),
      signer(),
      isJiraFactsReply,
    );
    return payload;
  };
  return {
    async facts(issue, leaseIds) {
      // Anybody can write a marker. What is no ID is no lease of this Hub.
      const asked = [...new Set(leaseIds)].filter(isLeaseId);
      const known: string[] = [];
      try {
        for (let at = 0; ; at += MAX_ASKED_LEASES) {
          const part = asked.slice(at, at + MAX_ASKED_LEASES);
          const facts = await factsOf(issue, part);
          known.push(...facts.knownLeaseIds);
          if (at + MAX_ASKED_LEASES >= asked.length)
            return { ...facts, knownLeaseIds: known };
        }
      } catch (error) {
        swallow(error, "the Hub did not say what it knows of the markers");
        return undefined;
      }
    },
    async tell(issue, evidence) {
      const message = { kind: "jira-claim.stop", v: 1, id: randomId() };
      try {
        await client.signed(
          JIRA_STOP_PATH,
          Object.assign(message, { payload: { ...issue, evidence } }),
          signer(),
          isJiraStopReply,
        );
        return true;
      } catch (error) {
        swallow(error, "the Hub did not take the evidence in");
        return false;
      }
    },
  };
}
