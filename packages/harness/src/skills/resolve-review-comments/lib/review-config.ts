import { isMapping } from "../../../../../../plugin/shared/config-layers.ts";
import {
  judgedRoot,
  parseReviewConfig,
  readOverlay,
  type ReviewConfig,
  withSource,
} from "../../../../../../plugin/shared/consumer.ts";
import { JigError } from "../../../../../../plugin/shared/errors.ts";
import { driveJudgmentConfig } from "../../../../../../plugin/shared/drive/judgment-policy.ts";
import {
  driveOverlaySource,
  driveOverlayValue,
} from "../../../../../../plugin/shared/drive/overlay.ts";

/** The lists that say whose findings count, which a drive takes from its policy. */
const JUDGED_LISTS = ["bots", "scanner_apps"] as const;

/**
 * The `review` section of `overlay` as this procedure reads it. A drive pass
 * takes `review.bots` and `review.scanner_apps` from the drive's policy and
 * the rest from the checkout, so a malformed list that the pull request
 * proposes does not stop the pass that has to repair it.
 */
export function procedureReviewConfig(
  overlay = readOverlay(judgedRoot()),
): ReviewConfig {
  const driven = driveJudgmentConfig() !== null;
  let review: ReviewConfig;
  try {
    review = parseReviewConfig(
      driven ? withoutJudgedLists(overlay.review) : overlay.review,
    );
  } catch (error) {
    throw withSource(overlay, "review", error);
  }
  if (!driven) return review;
  for (const list of JUDGED_LISTS) {
    const value = driveOverlayValue("review", list);
    if (value === undefined || value === null) continue;
    try {
      review = { ...review, ...parseReviewConfig({ [list]: value }) };
    } catch (error) {
      throw new JigError(
        "config-invalid",
        `${error instanceof Error ? error.message : String(error)}: ${driveOverlaySource(`review.${list}`)}`,
        { cause: error },
      );
    }
  }
  return review;
}

function withoutJudgedLists(review: unknown): unknown {
  if (!isMapping(review)) return review;
  return Object.fromEntries(
    Object.entries(review).filter(
      ([key]) => !(JUDGED_LISTS as readonly string[]).includes(key),
    ),
  );
}
