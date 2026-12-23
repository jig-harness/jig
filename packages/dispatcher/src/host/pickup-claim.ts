// Scope: tracker claim hooks run before the pickup's first snapshot.
import type { HostPorts } from "./attempt.ts";
import type { UndoClaim } from "./finished.ts";
import type { Grant } from "./hub.ts";
import { IssueIneligible } from "./issue.ts";
import type { ClaimRecord } from "./linear-claim.ts";
import type { Offer, Slot } from "./slot.ts";

export function pickupClaim(
  offer: Offer,
  grant: Grant,
  slot: Slot,
  linear: HostPorts["linear"],
  github: HostPorts["claimGithubFill"],
) {
  if (offer.target.targetKind === "pickup" && offer.target.idleFill) {
    return {
      async beforeRead(signal: AbortSignal) {
        if (!github)
          throw new IssueIneligible(
            "The dispatcher cannot take an idle pickup",
          );
        await github(offer, grant, signal);
      },
    };
  }
  if (!linear) return {};
  const claim: ClaimRecord = {};
  const save = () => slot.write({ phase: "granted", offer, grant, claim });
  return {
    beforeRead: (signal: AbortSignal) =>
      linear.claim(offer, grant, signal, claim, save),
    undoClaim: (...why: Parameters<UndoClaim>) =>
      linear.undoClaim(grant, claim, ...why),
    claim,
  };
}
