/**
 * How a drive's round records (`round-records.ts`) travel in its ledger: what
 * the ledger carries, what the size cut drops, what a reader does with a
 * malformed history, and what a takeover restores. They are telemetry, so
 * nothing about them ever refuses a ledger: a reader leaves a malformed
 * history out and reads the rest.
 */
import { isOptionalRoundRecords, type RoundRecord } from "./round-records.ts";

/** What `cut` names when the size cut drops older round records. */
const OLDER_ROUND_RECORDS_CUT = "the older round records";

/** How many of the newest rounds a ledger over its size limit keeps. */
const ROUNDS_KEPT_WHEN_CUT = 3;

/** The round records as the ledger carries them; absent for none. */
export function ledgerRoundFields(s: {
  roundRecords?: readonly RoundRecord[];
}): { roundRecords?: RoundRecord[] } {
  return s.roundRecords === undefined || s.roundRecords.length === 0
    ? {}
    : { roundRecords: [...s.roundRecords] };
}

/** `ledger` with only its newest round records, or `ledger` itself when that drops none. */
export function withOlderRoundRecordsCut<
  L extends { roundRecords?: RoundRecord[]; cut: string[] },
>(ledger: L): L {
  const records = ledger.roundRecords ?? [];
  return records.length > ROUNDS_KEPT_WHEN_CUT
    ? {
        ...ledger,
        roundRecords: records.slice(-ROUNDS_KEPT_WHEN_CUT),
        cut: [...ledger.cut, OLDER_ROUND_RECORDS_CUT],
      }
    : ledger;
}

/** Leaves a malformed history out of a parsed ledger. */
export function dropMalformedRounds(ledger: {
  round: number;
  roundRecords?: RoundRecord[];
}): void {
  if (!isOptionalRoundRecords(ledger.roundRecords, ledger.round))
    delete ledger.roundRecords;
}

/**
 * The history a clone resumes with: the ledger's when it carries one, none
 * when the ledger went back behind this clone's rounds (another round
 * history), else this clone's own.
 */
export function seedRoundRecords(
  local: { rounds: number; roundRecords?: RoundRecord[] },
  ledger: { round: number; roundRecords?: RoundRecord[] },
): { roundRecords?: RoundRecord[] } {
  if (ledger.roundRecords !== undefined)
    return { roundRecords: ledger.roundRecords };
  if (ledger.round < local.rounds) return { roundRecords: [] };
  return local.roundRecords === undefined
    ? {}
    : { roundRecords: local.roundRecords };
}
