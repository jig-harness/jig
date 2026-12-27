// Scope: offer the next review response or repair of a managed pull request.
import { type PullOfferOptions, startPullOffers } from "./pull-offers.ts";

export function startRounds(options: PullOfferOptions) {
  const { storage } = options;
  return startPullOffers(options, {
    pass: "rounds",
    due: storage.roundsToOffer,
    stage: (workId) => storage.roundStage?.(workId) ?? "repair",
    conflictPrecheck: (workId) => storage.roundNeedsPrecheck?.(workId) ?? false,
    offer: storage.offerRound,
  });
}
