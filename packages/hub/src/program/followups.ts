// Scope: offer the follow-up owed by a merged pull request.
import { type PullOfferOptions, startPullOffers } from "./pull-offers.ts";

export function startFollowups(options: PullOfferOptions) {
  return startPullOffers(options, {
    pass: "followups",
    due: options.storage.followupsToOffer,
    stage: () => "followup",
    offer: (terms) =>
      options.storage.offerFollowup({
        ...terms,
        pickupLabel: options.source?.pickupLabel,
      }),
  });
}
