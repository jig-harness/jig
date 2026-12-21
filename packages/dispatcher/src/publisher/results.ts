// Scope: give the hub one result of an attempt (OP-HOST-07) through the host's
// one signed client. A lost answer is asked for again under the same key.
import {
  isWorkResultReply,
  type WorkResultRequest,
} from "@jig/protocol/contract";
import {
  type HostSigner,
  type HubClient,
  randomId,
} from "@jig/protocol/hub-client";
import type { PublicationClaim } from "./proposal.ts";
import type { Ended } from "./publications.ts";

/** `signer` is asked for each request, because a rotation replaces the key. */
export function hubResults(client: HubClient, signer: () => HostSigner) {
  return async (payload: WorkResultRequest["payload"]): Promise<void> => {
    const message: WorkResultRequest = {
      kind: "work.result",
      v: 1,
      id: randomId(),
      payload,
    };
    await client.signed(
      "/v1/work/result",
      message,
      signer(),
      isWorkResultReply,
    );
  };
}

function didWhat({ attempt, round, followup }: PublicationClaim): string {
  if (round) return `Finished round ${attempt} of`;
  return followup
    ? "Followed up the merge of"
    : "Opened the draft pull request";
}

const WROTE = {
  "create-followup": "Filed",
  comment: "Commented",
  "state-transition": "Closed",
} as const;

/** What a person reads of the end: the writes, how it ended, and what a
 * follow-up left out. */
export function summaryOf(claim: PublicationClaim, end: Ended): string {
  const written = (end.written ?? []).map(({ action, url }) =>
    url ? `${WROTE[action]} ${url}` : WROTE[action],
  );
  if (end.state !== "published")
    return [...written, end.reason].join("\n").slice(0, 1_024);
  const { pullRequest, undone, leftOut = [] } = end;
  return [
    ...written,
    `${didWhat(claim)} ${claim.repo}#${pullRequest}${undone ? `. ${undone}` : ""}`,
    ...leftOut.map((what) => `Left out: ${what.slice(0, 200)}`),
  ]
    .join("\n")
    .slice(0, 1_024);
}
