/**
 * A drive's counted rounds as the line carries them (`LineRound`): the
 * records the drive's own gate kept on its ledger (`round-records.ts`), then
 * what the line before already held, then the dispatcher's thread samples,
 * which know the unresolved threads alone. Every round from the first one
 * kept to the current one is in the list; one nobody observed is a whole gap.
 */
import type { Ledger } from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { roundRecordsLostThrough } from "../../skills/drive-pr/scripts/lib/state/ledger-rounds.ts";
import type {
  RoundFact,
  RoundGap,
  RoundRecord,
} from "../../skills/drive-pr/scripts/lib/state/round-records.ts";
import type { ThreadSample } from "./launches.ts";
import type {
  LineEvidenceGap,
  LineRound,
  LineWork,
} from "./line-evidence-contract.ts";

/** The most rounds one piece of work lists. */
export const MAX_ROUNDS = 20;

/** What a drive's ledger says of its rounds. */
export interface DriveRounds {
  round: number;
  records: readonly RoundRecord[];
  /** The last round whose record was kept and then lost; `0` for none. */
  lostThrough: number;
}

/** The rounds of a ledger that read. */
export function driveRounds(
  ledger: Pick<Ledger, "round" | "roundRecords" | "roundRecordsLost" | "cut">,
): DriveRounds {
  return {
    round: ledger.round,
    records: ledger.roundRecords ?? [],
    lostThrough: roundRecordsLostThrough(ledger),
  };
}

const NOT_READ = "the drive's gate did not read it";

/** What a person reads for each reason a gate gives. */
const REASONS: Record<RoundGap, string | Partial<Record<RoundFact, string>>> = {
  "not-read": NOT_READ,
  truncated: "a review thread holds more comments than one read returns",
  unsettled: {
    buildFailed: "the checks had no verdict yet",
    conflict: "the forge had not said yet whether it conflicts",
  },
  "no-earlier-round":
    "the round before kept no record to tell new comments from old",
};

function reasonOf(fact: string, gap: RoundGap): string {
  const reason = REASONS[gap];
  return typeof reason === "string"
    ? reason
    : (reason[fact as RoundFact] ?? NOT_READ);
}

/** The gate's record of a round, its gaps in a person's words. */
function recorded(record: RoundRecord): LineRound {
  const { seenComment: _mark, gaps, ...facts } = record;
  return {
    ...facts,
    gaps: Object.entries(gaps).map(([field, gap]) => ({
      field,
      reason: reasonOf(field, gap),
    })),
  };
}

/** A round the line has no record of, told apart from one whose record was lost. */
const unseen = (round: number, lostThrough: number): LineRound => ({
  round,
  head: null,
  at: null,
  newComments: null,
  unresolved: null,
  buildFailed: null,
  conflict: null,
  gaps: [
    {
      field: "round",
      reason:
        round <= lostThrough
          ? "the drive's record of this round did not read, or was cut for size"
          : "no record of this round was kept",
    },
  ],
});

const isWholeGap = (round: LineRound): boolean =>
  round.gaps.some((gap) => gap.field === "round");

const SAMPLE_ONLY: LineEvidenceGap[] = (
  ["head", "newComments", "buildFailed", "conflict"] as const
).map((field) => ({
  field,
  reason: "only a count of its unresolved threads was kept for this round",
}));

/** `round` with the tick's thread sample where the gate left no count. */
function withSample(
  round: LineRound,
  sample: ThreadSample | undefined,
): LineRound {
  if (sample === undefined || round.unresolved !== null) return round;
  return {
    ...round,
    at: round.at ?? sample.at,
    unresolved: sample.threads,
    gaps: isWholeGap(round)
      ? SAMPLE_ONLY
      : round.gaps.filter((gap) => gap.field !== "unresolved"),
  };
}

/** A pull request's rounds up to the newest one known. */
export function lineRounds(known: {
  /** Absent when the drive's ledger did not read, or there is none. */
  drive?: DriveRounds | undefined;
  /** Why an absent drive is an unread ledger; absent when no drive names this work. */
  driveMissing?: string | undefined;
  samples: readonly ThreadSample[];
  before: readonly LineRound[];
}): Pick<LineWork, "rounds" | "roundsOmitted"> & { gap?: LineEvidenceGap } {
  const newest = (rounds: ReadonlyArray<{ round: number }>): number =>
    Math.max(0, ...rounds.map((r) => r.round));
  const current =
    known.drive?.round ?? Math.max(newest(known.before), newest(known.samples));
  const first = Math.max(1, current - MAX_ROUNDS + 1);
  // A ledger behind the line's own rounds is another drive's history.
  const earlier = newest(known.before) > current ? [] : known.before;
  const held = new Map([
    ...earlier.filter((r) => !isWholeGap(r)).map((r) => [r.round, r] as const),
    ...(known.drive?.records ?? []).map((r) => [r.round, recorded(r)] as const),
  ]);
  const lost = known.drive?.lostThrough ?? 0;
  const samples = new Map(known.samples.map((s) => [s.round, s]));
  return {
    rounds: Array.from({ length: Math.max(0, current - first + 1) }, (_, i) => {
      const round = first + i;
      return withSample(
        held.get(round) ?? unseen(round, lost),
        samples.get(round),
      );
    }),
    roundsOmitted: first - 1,
    ...(known.driveMissing === undefined
      ? {}
      : { gap: { field: "rounds", reason: known.driveMissing } }),
  };
}
