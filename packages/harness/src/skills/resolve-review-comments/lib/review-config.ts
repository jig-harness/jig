import { isMapping } from "../../../../../../plugin/shared/config-layers.ts";
import {
  parseReviewConfig,
  readOverlay,
  withSource,
} from "../../../../../../plugin/shared/consumer.ts";
import { JigError } from "../../../../../../plugin/shared/errors.ts";
import { driveJudgmentConfig } from "../../../../../../plugin/shared/drive/judgment-policy.ts";
import {
  driveOverlaySource,
  driveOverlayValue,
} from "../../../../../../plugin/shared/drive/overlay.ts";

export type ReviewConfig = ReturnType<typeof parseReviewConfig>;

/**
 * The `review` section of `overlay` as this procedure reads it. A drive pass
 * takes `review.bots` from the drive's policy and the rest from the checkout,
 * so a malformed list that the pull request proposes does not stop the pass
 * that has to repair it.
 */
export function procedureReviewConfig(overlay = readOverlay()): ReviewConfig {
  const driven = driveJudgmentConfig() !== null;
  let review: ReviewConfig;
  try {
    review = parseReviewConfig(
      driven ? withoutBots(overlay.review) : overlay.review,
    );
  } catch (error) {
    throw withSource(overlay, "review", error);
  }
  const bots = driven ? driveOverlayValue("review", "bots") : undefined;
  if (bots === undefined || bots === null) return review;
  try {
    return { ...review, ...parseReviewConfig({ bots }) };
  } catch (error) {
    throw new JigError(
      "config-invalid",
      `${error instanceof Error ? error.message : String(error)}: ${driveOverlaySource("review.bots")}`,
      { cause: error },
    );
  }
}

function withoutBots(review: unknown): unknown {
  if (!isMapping(review)) return review;
  const { bots: _proposed, ...own } = review;
  return own;
}
