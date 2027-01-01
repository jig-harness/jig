// Scope: asking the hub for an offer. What is asked is on disk first, because
// until the hub answers, nobody knows whether this host holds the work.
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { randomId } from "@jig/protocol/hub-client";
import type { HostPorts, NotTaken } from "./attempt.ts";
import { type Grant, type HostHub, mayAnswerLater } from "./hub.ts";
import { untilAnswered } from "./lease.ts";
import type { Offer, Slot } from "./slot.ts";

export function offerClaims(
  { hub, log, disk }: Pick<HostPorts, "hub" | "log" | "disk">,
  shutdown: AbortSignal,
) {
  async function claim(slot: Slot, offer: Offer) {
    const { offerId, workId, evaluationGeneration, grantRevision } = offer;
    const asked = {
      idempotencyKey: `claim:${randomId()}`,
      offerId,
      workId,
      expectedEvidenceRevision: offer.evidenceRevision,
      evaluationGeneration,
      grantRevision,
    };
    slot.write({ phase: "claiming", offer, claim: asked });
    return await askClaim(slot, offer, asked);
  }

  /** Ask for a claim that is on disk, as often as it takes: until the hub
   * answers, nobody knows whether this host holds the work. While the hub reads
   * a source again, as it does after each of its starts, it refuses a claim
   * that rests on that source and later serves the same offer again. */
  async function askClaim(
    slot: Slot,
    offer: Offer,
    asked: Parameters<HostHub["claim"]>[0],
  ): Promise<Grant | NotTaken> {
    let grant: Grant;
    try {
      grant = await untilAnswered(() => hub.claim(asked), shutdown);
    } catch (error) {
      if (!(error instanceof HubRefusal) || mayAnswerLater(error)) throw error;
      log("claim-refused", { workId: offer.workId, code: error.code });
      await disk.until(offer, () => slot.clear());
      return error.code === "stale-revision" ? "refused-for-now" : "refused";
    }
    // The next process asks for the claim again when this one ends before the
    // disk takes the hub's answer.
    const isSaved = await disk.until(grant, () =>
      slot.write({ phase: "granted", offer, grant }),
    );
    if (!isSaved) return "refused";
    log("claimed", { workId: grant.workId, attempt: grant.attempt });
    return grant;
  }

  return { claim, askClaim };
}
