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
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { PASSING } from "../effects/hub.ts";
import { swallow } from "../../../../plugin/shared/errors.ts";

/** The lease of the issue that is being claimed. */
export type ClaimedIssue = Omit<JiraFactsRequest["payload"], "leaseIds">;

/** The most lease IDs that one claim asks about. Anybody can write markers, so
 * an issue with more of them proves nothing. */
const MAX_MARKERS = 1_000;
/** What all questions of one call may take together. */
const DEADLINE_MS = 10_000;

export interface JiraClaimHub {
  /** What the Hub knows of these leases, which came out of markers. Undefined
   * without an answer about every one in time: then nothing is proved. */
  facts(
    issue: ClaimedIssue,
    leaseIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<JiraFactsReply["payload"] | undefined>;
  /** What the Hub did with the evidence. Only after a silence can telling it
   * again help. */
  tell(
    issue: ClaimedIssue,
    evidence: JiraEvidence,
    signal?: AbortSignal,
  ): Promise<"taken" | "refused" | "silent">;
}

/** `signer` is asked for each request, because a rotation replaces the key. */
export function jiraClaimHub(
  client: Pick<HubClient, "signed">,
  signer: () => HostSigner,
): JiraClaimHub {
  const factsOf = async (
    issue: ClaimedIssue,
    leaseIds: readonly string[],
    signal: AbortSignal,
  ) => {
    const message = { kind: "jira-claim.facts", v: 1, id: randomId() };
    const { payload } = await client.signed(
      JIRA_FACTS_PATH,
      Object.assign(message, { payload: { ...issue, leaseIds } }),
      signer(),
      isJiraFactsReply,
      { deadlineMs: DEADLINE_MS, signal },
    );
    return payload;
  };
  return {
    async facts(issue, leaseIds, signal) {
      // Anybody can write a marker. What is no ID is no lease of this Hub.
      const asked = [...new Set(leaseIds)].filter(isLeaseId);
      if (asked.length > MAX_MARKERS) return undefined;
      const deadline = AbortSignal.timeout(DEADLINE_MS);
      const within = signal ? AbortSignal.any([deadline, signal]) : deadline;
      const known: string[] = [];
      try {
        for (let at = 0; ; at += MAX_ASKED_LEASES) {
          const part = asked.slice(at, at + MAX_ASKED_LEASES);
          const facts = await factsOf(issue, part, within);
          // An answer that came too late counts as none.
          within.throwIfAborted();
          known.push(...facts.knownLeaseIds);
          if (at + MAX_ASKED_LEASES >= asked.length)
            return { ...facts, knownLeaseIds: known };
        }
      } catch (error) {
        swallow(error, "the Hub did not say what it knows of the markers");
        return undefined;
      }
    },
    async tell(issue, evidence, signal) {
      const message = { kind: "jira-claim.stop", v: 1, id: randomId() };
      try {
        await client.signed(
          JIRA_STOP_PATH,
          Object.assign(message, { payload: { ...issue, evidence } }),
          signer(),
          isJiraStopReply,
          { deadlineMs: DEADLINE_MS, ...(signal ? { signal } : {}) },
        );
        return "taken";
      } catch (error) {
        swallow(error, "the Hub did not take the evidence in");
        const isFinal = error instanceof HubRefusal && !PASSING.has(error.code);
        return isFinal ? "refused" : "silent";
      }
    },
  };
}
