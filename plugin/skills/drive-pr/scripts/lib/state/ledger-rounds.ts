/**
 * How a drive's round records (`round-records.ts`) travel in its ledger: what
 * the ledger carries, how they give way to its size limit, what a reader does
 * with a history it cannot read, and what a takeover restores. They are
 * telemetry, so nothing about them refuses a ledger or costs it another field.
 *
 * A record that was kept and then lost (it did not read, or the size cut
 * dropped it) is never shown as one nobody kept: `roundRecordsLostThrough`
 * says up to which round that happened.
 */
import { type RoundRecord, readableRoundFields } from "./round-records.ts";

/** What `cut` names when the size cut drops the older round records, or all of them. */
const OLDER_ROUND_RECORDS_CUT = "the older round records";
const ROUND_RECORDS_CUT = "the round records";

/** How many of the newest rounds a ledger over its size limit keeps while they fit. */
const ROUNDS_KEPT_WHEN_CUT = 3;

/** A state's or ledger's round records, and the last round whose record was lost. */
export interface RoundRecordFields {
  roundRecords?: RoundRecord[];
  roundRecordsLost?: number;
}

/** The round records as the ledger carries them; absent for none. */
export function ledgerRoundFields(s: RoundRecordFields): RoundRecordFields {
  return {
    ...(s.roundRecords === undefined || s.roundRecords.length === 0
      ? {}
      : { roundRecords: [...s.roundRecords] }),
    ...(s.roundRecordsLost === undefined
      ? {}
      : { roundRecordsLost: s.roundRecordsLost }),
  };
}

type WithRounds = RoundRecordFields & { cut: string[] };

/** `ledger` with only its newest round records; `null` when that drops none. */
function withOlderRoundRecordsCut<L extends WithRounds>(ledger: L): L | null {
  const records = ledger.roundRecords ?? [];
  return records.length > ROUNDS_KEPT_WHEN_CUT
    ? {
        ...ledger,
        roundRecords: records.slice(-ROUNDS_KEPT_WHEN_CUT),
        cut: [OLDER_ROUND_RECORDS_CUT, ...ledger.cut],
      }
    : null;
}

/**
 * Render `ledger`, its round records giving way first: whole, then with the
 * newest alone, then with none. `fits` renders a ledger as it stands, `null`
 * when it is too long. `renderRest` renders one without round records, cutting
 * what it must, so what it keeps never depends on them. The cut is named
 * wherever its name fits; the name is no reason to drop anything else either.
 */
export function renderRoundsFirst<L extends WithRounds>(
  ledger: L,
  fits: (candidate: L) => { body: string; ledger: L } | null,
  renderRest: (plain: L) => { body: string; ledger: L } | { error: string },
): { body: string; ledger: L } | { error: string } {
  const older = withOlderRoundRecordsCut(ledger);
  const kept = fits(ledger) ?? (older === null ? null : fits(older));
  if (kept !== null) return kept;
  const plain = { ...ledger };
  delete plain.roundRecords;
  delete plain.roundRecordsLost;
  const rest = renderRest(plain);
  if (ledger.roundRecords === undefined || "error" in rest) return rest;
  const named = [ROUND_RECORDS_CUT, ...rest.ledger.cut];
  return fits({ ...rest.ledger, cut: named }) ?? rest;
}

/** Leaves out of a parsed ledger a history that does not read, and marks its rounds lost. */
export function dropUnreadableRounds(
  ledger: RoundRecordFields & { round: number },
): void {
  const read = readableRoundFields(ledger, ledger.round);
  delete ledger.roundRecords;
  delete ledger.roundRecordsLost;
  Object.assign(ledger, read);
}

/**
 * The last round whose record `ledger` lost, `0` for none. A round up to it
 * with no record had one, or may have had one, that did not read or was cut;
 * a round after it with no record is one whose gate kept none.
 */
export function roundRecordsLostThrough(
  ledger: RoundRecordFields & { round: number; cut?: readonly string[] },
): number {
  const cut = ledger.cut ?? [];
  const cutThrough =
    cut.includes(ROUND_RECORDS_CUT) || cut.includes(OLDER_ROUND_RECORDS_CUT)
      ? (ledger.roundRecords?.[0]?.round ?? ledger.round + 1) - 1
      : 0;
  return Math.max(ledger.roundRecordsLost ?? 0, cutThrough);
}

/**
 * The history a clone resumes with: the ledger's when it carries one, none
 * when the ledger went back behind this clone's rounds (another round
 * history), else this clone's own. The rounds lost on the way stay marked.
 */
export function seedRoundRecords(
  local: RoundRecordFields & { rounds: number },
  ledger: RoundRecordFields & { round: number; cut: readonly string[] },
): RoundRecordFields {
  const own =
    ledger.round < local.rounds
      ? { roundRecords: [], roundRecordsLost: 0 }
      : local;
  const records = ledger.roundRecords ?? own.roundRecords;
  const lost = Math.max(
    roundRecordsLostThrough(ledger),
    own.roundRecordsLost ?? 0,
  );
  return {
    ...(records === undefined ? {} : { roundRecords: records }),
    ...(lost === 0 ? {} : { roundRecordsLost: lost }),
  };
}
