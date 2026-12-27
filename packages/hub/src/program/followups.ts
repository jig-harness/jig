// Scope: offer the follow-up owed by a merged pull request.
import { freshMergeForOffer } from "./adoptions.ts";
import { type PullOfferOptions, startPullOffers } from "./pull-offers.ts";

export function startFollowups(options: PullOfferOptions) {
  const { storage, clock, source } = options;
  return startPullOffers(options, {
    pass: "followups",
    due: storage.followupsToOffer,
    stage: () => "followup",
    ...(source ? { reread: freshMergeForOffer(storage, clock, source) } : {}),
    offer: (terms) =>
      storage.offerFollowup({
        ...terms,
        pickupLabel: source?.pickupLabel,
      }),
  });
}
