/** Stored decline-ladder evidence and its validation, independent of state I/O. */
import {
  isFindingGrounds,
  type FindingGrounds,
} from "../../../../../../../plugin/shared/drive/finding-grounds.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";

const SEVERITY_TOKENS = [
  "blocker",
  "high",
  "medium",
  "low",
  "unknown",
] as const;

export interface RecordedLadderVerdict {
  key: string;
  stance: "accepted" | "declined";
  round: number;
  /** The severity the triaging pass read for the finding, beside its verdict. */
  severity?: (typeof SEVERITY_TOKENS)[number];
  /** For a `high` or `blocker` finding, whether its four grounds were present, absent or unreadable. */
  grounds?: FindingGrounds;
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
    (value.grounds === undefined || isFindingGrounds(value.grounds))
  );
}

export function isOptionalLadderVerdicts(value: unknown): boolean {
  return (
    value === undefined || (Array.isArray(value) && value.every(isVerdict))
  );
}
