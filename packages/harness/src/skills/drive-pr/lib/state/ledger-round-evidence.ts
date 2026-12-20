/**
 * Per-round review/CI/conflict observations mirrored on the drive ledger
 * (`Ledger.roundEvidence`), optional for full backward compatibility with
 * older ledgers. Absent counts stay `null` (never coerced to `0`), and build
 * failure and merge conflict stay independent booleans so overlapping failures
 * and conflicts never collapse either.
 */
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";

/** Maximum number of round observations retained in a ledger mirror. */
export const ROUND_EVIDENCE_WINDOW = 50;

/** What `cut` names when the size cut drops round evidence history. */
export const ROUND_EVIDENCE_CUT = "the round evidence";
export const OLDER_ROUND_EVIDENCE_CUT = "the older round evidence";

/** One round's observed facts mirrored in the drive ledger. */
export interface LedgerRoundObservation {
  round: number;
  /** Head commit SHA observed for this round; `null` when unknown. */
  head: string | null;
  /** New review comments observed in this round; `null` when unread (never `0`). */
  newComments: number | null;
  /** First-observed unresolved thread count for this round; `null` when unsampled. */
  unresolvedThreads: number | null;
  /** When the observation was recorded (UTC ISO); `null` when unknown. */
  observedAt: string | null;
  /** Whether required/CI checks failed in this round; `null` when unread. */
  buildFailed: boolean | null;
  /** Whether a merge conflict with base was observed in this round; `null` when unread. */
  hasConflict: boolean | null;
}

const isNullOrCount = (v: unknown): boolean =>
  v === null || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);

const isNullOrBool = (v: unknown): boolean =>
  v === null || typeof v === "boolean";

const isNullOrTime = (v: unknown): boolean =>
  v === null || (typeof v === "string" && Number.isFinite(parseMs(v)));

/** Whether `entry` is a well-formed `LedgerRoundObservation`. */
export function isRoundObservation(
  entry: unknown,
): entry is LedgerRoundObservation {
  if (!isRecord(entry)) return false;
  return (
    typeof entry.round === "number" &&
    Number.isSafeInteger(entry.round) &&
    entry.round >= 1 &&
    (entry.head === null || typeof entry.head === "string") &&
    isNullOrCount(entry.newComments) &&
    isNullOrCount(entry.unresolvedThreads) &&
    isNullOrTime(entry.observedAt) &&
    isNullOrBool(entry.buildFailed) &&
    isNullOrBool(entry.hasConflict)
  );
}

/** Whether a ledger's optional `roundEvidence` array is valid and bounded. */
export function isOptionalLedgerRoundEvidence(
  value: unknown,
  round: unknown,
): boolean {
  if (value === undefined) return true;
  if (
    typeof round !== "number" ||
    !Number.isInteger(round) ||
    round < 0 ||
    !Array.isArray(value) ||
    value.length > ROUND_EVIDENCE_WINDOW
  )
    return false;
  let previous = 0;
  for (const entry of value) {
    if (!isRoundObservation(entry)) return false;
    if (entry.round <= previous || (round > 0 && entry.round > round))
      return false;
    previous = entry.round;
  }
  return true;
}

/** Trim `roundEvidence` oldest-first until the rendered ledger fits `limit`. */
export function cutRoundEvidenceToFit<
  L extends { roundEvidence?: LedgerRoundObservation[]; cut: string[] },
>(
  ledger: L,
  limit: number,
  measure: (candidate: L) => { body: string; bytes: number },
): { ledger: L; body: string } | { ledger: L } {
  const entries = ledger.roundEvidence ?? [];
  if (entries.length === 0) return { ledger };
  const cutBefore = ledger.cut.filter(
    (c) => c !== ROUND_EVIDENCE_CUT && c !== OLDER_ROUND_EVIDENCE_CUT,
  );
  let current = ledger;
  for (let keep = entries.length - 1; keep >= 0; keep--) {
    current = {
      ...ledger,
      ...(keep === 0
        ? { roundEvidence: undefined }
        : { roundEvidence: entries.slice(entries.length - keep) }),
      cut: [
        ...cutBefore,
        keep === 0 ? ROUND_EVIDENCE_CUT : OLDER_ROUND_EVIDENCE_CUT,
      ],
    };
    const measured = measure(current);
    if (measured.bytes <= limit)
      return { ledger: current, body: measured.body };
  }
  return { ledger: current };
}
