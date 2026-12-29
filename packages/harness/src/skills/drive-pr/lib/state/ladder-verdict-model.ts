/** Stored decline-ladder evidence and its validation, independent of state I/O. */
import {
  isFindingGrounds,
  isGroundStatus,
} from "../../../../../../../plugin/shared/drive/finding-grounds.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import type { LadderGroundsObservation } from "../../../../shared/review-threads/ladder-review.ts";

const SEVERITY_TOKENS = [
  "blocker",
  "high",
  "medium",
  "low",
  "unknown",
] as const;

export interface RecordedLadderVerdict extends LadderGroundsObservation {
  key: string;
  stance: "accepted" | "declined";
  round: number;
  /** The severity the triaging pass read for the finding, beside its verdict. */
  severity?: (typeof SEVERITY_TOKENS)[number];
  /**
   * Written by `record-grounds` for a finding the ladder did not judge. Its
   * stance is always `declined`, so no reader takes it for an accepting one.
   */
  observed?: true;
}

function usableGrounds(value: Record<string, unknown>): boolean {
  const { grounds, passGrounds, loweredStance } = value;
  if (passGrounds !== undefined && !isGroundStatus(passGrounds)) return false;
  if (grounds !== undefined && !isFindingGrounds(grounds)) return false;
  if (loweredStance === undefined) return true;
  return (
    (loweredStance === "accepted" || loweredStance === "declined") &&
    (passGrounds ?? grounds?.status) === "absent"
  );
}

export function isVerdict(value: unknown): value is RecordedLadderVerdict {
  return (
    isRecord(value) &&
    typeof value.key === "string" &&
    value.key !== "" &&
    !/[\n\r]/.test(value.key) &&
    (value.stance === "accepted" || value.stance === "declined") &&
    typeof value.round === "number" &&
    Number.isSafeInteger(value.round) &&
    value.round >= 0 &&
    (value.severity === undefined ||
      (typeof value.severity === "string" &&
        (SEVERITY_TOKENS as readonly string[]).includes(value.severity))) &&
    (value.observed === undefined ||
      (value.observed === true && value.stance === "declined")) &&
    usableGrounds(value)
  );
}

export function isOptionalLadderVerdicts(value: unknown): boolean {
  return (
    value === undefined || (Array.isArray(value) && value.every(isVerdict))
  );
}
