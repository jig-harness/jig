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

import type { Prepared } from "./publications.ts";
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
