// Scope: give the hub one result of an attempt (OP-HOST-07) through the host's
// one signed client. A lost answer is asked for again under the same key.
import { HubRefusal } from "@jig/protocol/enrollment-failure";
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
import type { Ended, Prepared } from "./publications.ts";
import type { PublishRequest } from "./publish.ts";

/** Build the keyed result once, so every retry sends the same payload. */
export function proposalResult(
  request: Pick<PublishRequest, "claim" | "proposal" | "executionMeta">,
  prepared: Prepared,
  asked: boolean,
  dashboardApproval: boolean | undefined,
): WorkResultRequest["payload"] {
  const { claim, proposal } = request;
  const preview = dashboardApproval && asked ? prepared.preview : undefined;
  return {
    // The owner may turn the approval off while a proposal waits for it. That
    // is another report, and a key stands for one report.
    idempotencyKey: `proposal:${prepared.id}${preview ? ":dashboard" : asked ? "" : ":unasked"}`,
    workId: claim.workId,
    attempt: claim.attempt,
    leaseId: claim.leaseId,
    resultKind: "proposal",
    outcome: "proposed",
    evidenceRevision: claim.evidenceRevision,
    ...(prepared.patchDigest ? { patchDigest: prepared.patchDigest } : {}),
    ...(asked ? { approvalId: prepared.id } : {}),
    ...(preview ? { publicationPreview: preview } : {}),
    artifactDigests: proposal.artifacts.map(
      ({ artifactId, kind, digest, sizeBytes }) => ({
        artifactId,
        kind,
        digest,
        sizeBytes,
      }),
    ),
    usage: proposal.usage,
    ...(request.executionMeta ? { executionMeta: request.executionMeta } : {}),
    ...(proposal.learningSignals
      ? { learningSignals: proposal.learningSignals }
      : {}),
    summary: proposal.summary,
    completedAtMs: prepared.preparedAtMs,
  };
}

/** `signer` is asked for each request, because a rotation replaces the key. */
export function hubResults(client: HubClient, signer: () => HostSigner) {
  async function send(payload: WorkResultRequest["payload"]) {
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
  }
  const refusedAs = (error: unknown, code: string) =>
    error instanceof HubRefusal && error.code === code;

  return async (payload: WorkResultRequest["payload"]): Promise<void> => {
    try {
      await send(payload);
    } catch (error) {
      const { executionMeta, ...legacy } = payload;
      if (!executionMeta || !refusedAs(error, "invalid-request")) throw error;
      // The Hub went back to a release that does not know where a run took
      // place. The result counts more than its details.
      try {
        await send(legacy);
      } catch (again) {
        // The key stands for this one report, so the Hub held it already.
        if (!refusedAs(again, "key-reused")) throw again;
      }
    }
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
