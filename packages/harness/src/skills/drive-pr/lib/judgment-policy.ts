import { readPolicySnapshot } from "../../../../../../plugin/shared/autonomy.ts";
import { JigError } from "../../../../../../plugin/shared/errors.ts";
import { failFrom } from "../../../../../../plugin/shared/cli.ts";
import { holdLabelPolicy } from "../../../../../../plugin/shared/drive/ci-policy.ts";
import { driveJudgmentConfig } from "../../../../../../plugin/shared/drive/judgment-policy.ts";
import {
  changeAreasCatalogPath,
  driveOverlaySource,
  driveOverlayValue,
  reviewSeverityFormats,
  gatesCommand,
  requiredChecksSetting,
  reviewerApp,
  reviewerCheckPattern,
  reviewerEvidence,
  reviewedShaMarker,
  skipNoticeMarker,
  stickyMarker,
  validationPlanCommand,
} from "../../../../../../plugin/shared/drive/overlay.ts";
import { driveMarkReadySetting } from "../../../../../../plugin/shared/drive/pr-policy.ts";
import { parseSeverityFormats } from "../../../../../../plugin/shared/drive/severity-formats.ts";
import {
  maxTotalRoundsSetting,
  maxWallClockHoursSetting,
} from "./circuit-settings.ts";
import { checkPattern } from "./merge-ready.ts";
import { DecodeError } from "../../../../../../plugin/shared/guards.ts";
import { parseReviewConfig } from "../../../../../../plugin/shared/consumer.ts";

// The app identifies the reviewer. Its anchored pattern distinguishes the
// posting check from the app's other checks, which may have a different verdict.
let cachedReviewerCheck: { pattern: string; regex: RegExp } | undefined;

export function reviewerCheck(): RegExp {
  const pattern = reviewerCheckPattern();
  if (cachedReviewerCheck?.pattern === pattern)
    return cachedReviewerCheck.regex;
  try {
    const regex = checkPattern(pattern);
    cachedReviewerCheck = { pattern, regex };
    return regex;
  } catch (error) {
    throw new DecodeError(
      driveOverlaySource("review.reviewer_check_pattern"),
      "$.review.reviewer_check_pattern",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * Check the policy before the driver or its status gate can make a decision:
 * every setting that judges the pull request, and that the base (for a stacked
 * pull request also the layer below) can be read at all.
 */
export function validateDriveJudgmentPolicy(): void {
  try {
    if (driveJudgmentConfig() === null) return;
    const base = readPolicySnapshot();
    if (base.from === "unreadable")
      throw new JigError(
        "config-invalid",
        `cannot read the base configuration: ${base.reason}`,
      );
    reviewerApp();
    reviewerCheck();
    reviewerEvidence();
    parseReviewConfig({ bots: driveOverlayValue("review", "bots") ?? [] });
    driveMarkReadySetting();
    parseSeverityFormats(
      reviewSeverityFormats(),
      driveOverlaySource("review.severity_formats"),
    );
    reviewedShaMarker();
    skipNoticeMarker();
    stickyMarker();
    requiredChecksSetting();
    holdLabelPolicy();
    maxTotalRoundsSetting();
    maxWallClockHoursSetting();
    gatesCommand();
    validationPlanCommand();
    changeAreasCatalogPath();
  } catch (error) {
    failFrom(
      error,
      1,
      `drive policy: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
