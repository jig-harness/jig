/**
 * What a drive's round gate observed of each counted round, kept once per
 * round for the dashboard's Work view: the review comments new at the gate,
 * the unresolved threads, whether a check on the head was failing and whether
 * the pull request conflicted with its base. It is telemetry: no gate, brake
 * or convergence decision reads it.
 *
 * A fact the gate did not observe is `null` and `gaps` says why, never zero
 * or `false`. The first observation of a round stands: a later pass on the
 * same head reads the threads after its own replies, which is not what the
 * round began with. A failing check and a conflict are separate facts, and a
 * round can have both.
 *
 * `newComments` counts the comments of the threads open at the gate, within
 * the drive's scope, whose comment id is above every id the gates before it
 * saw. The forge numbers review comments upwards, so the highest id seen is
 * all a round hands to the next (`seenComment`). Round 1 counts every comment
 * on its open threads. A round whose predecessor left no mark cannot tell new
 * from old and says so.
 */
import { isRecord } from "../../../../../shared/guards.ts";
import { parseMs } from "../../../../../shared/time.ts";

/** How many of the newest rounds are kept. */
export const ROUND_RECORDS_WINDOW = 20;

/** The facts a round's gate can observe. */
export const ROUND_FACTS = [
  "newComments",
  "unresolved",
  "buildFailed",
  "conflict",
] as const;
export type RoundFact = (typeof ROUND_FACTS)[number];

/**
 * Why a fact is `null`: the gate did not read it; a thread held more comments
 * than one read returns; the checks or the mergeability had no verdict yet;
 * or the round before left no mark to count from.
 */
export const ROUND_GAPS = [
  "not-read",
  "truncated",
  "unsettled",
  "no-earlier-round",
] as const;
export type RoundGap = (typeof ROUND_GAPS)[number];

export interface RoundRecord {
  round: number;
  head: string;
  /** When the gate observed it. */
  at: string;
  newComments: number | null;
  unresolved: number | null;
  buildFailed: boolean | null;
  conflict: boolean | null;
  /** Why each `null` fact is one. */
  gaps: Partial<Record<RoundFact, RoundGap>>;
  /** The highest review comment id seen up to this round, `0` for none; `null` when it is not known. */
  seenComment: number | null;
}

/** One gate's reading, before it is placed in the drive's history. */
export interface RoundObservation {
  head: string;
  /** The ids of every comment on the open threads; `null` when they were not all read, which `gaps.newComments` explains. */
  comments: number[] | null;
  unresolved: number | null;
  buildFailed: boolean | null;
  conflict: boolean | null;
  gaps: Partial<Record<RoundFact, RoundGap>>;
}

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const nullOr =
  (check: (v: unknown) => boolean) =>
  (v: unknown): boolean =>
    v === null || check(v);
const isFlag = (v: unknown): boolean => typeof v === "boolean";
const isHead = (v: unknown): boolean =>
  typeof v === "string" && /^[0-9A-Za-z]{1,64}$/.test(v);

const isGaps = (v: unknown): boolean =>
  isRecord(v) &&
  Object.entries(v).every(
    ([fact, gap]) =>
      (ROUND_FACTS as readonly string[]).includes(fact) &&
      (ROUND_GAPS as readonly unknown[]).includes(gap),
  );

/** Whether each fact is either observed or explained, and never both. */
const explained = (v: Record<string, unknown>): boolean =>
  ROUND_FACTS.every(
    (fact) =>
      (v[fact] === null) ===
      ((v.gaps as Record<string, unknown>)[fact] !== undefined),
  );

const isTime = (v: unknown): boolean =>
  typeof v === "string" && Number.isFinite(parseMs(v));

function isRoundRecord(v: unknown): v is RoundRecord {
  return (
    isRecord(v) &&
    isCount(v.round) &&
    v.round >= 1 &&
    isHead(v.head) &&
    isTime(v.at) &&
    [v.newComments, v.unresolved, v.seenComment].every(nullOr(isCount)) &&
    [v.buildFailed, v.conflict].every(nullOr(isFlag)) &&
    isGaps(v.gaps) &&
    explained(v)
  );
}

/** Whether a stored or published `roundRecords` is absent, or a bounded history that ends no later than `round`. */
export function isOptionalRoundRecords(
  value: unknown,
  round: unknown,
): value is RoundRecord[] | undefined {
  if (value === undefined) return true;
  return (
    isCount(round) &&
    Array.isArray(value) &&
    value.length <= ROUND_RECORDS_WINDOW &&
    value.every(isRoundRecord) &&
    value.every((r, i) => r.round > (value[i - 1]?.round ?? 0)) &&
    (value.at(-1)?.round ?? 0) <= round
  );
}

/** Why a `--stdin-json` `evidence` is not a gate's reading, or `null`. */
export function observationProblem(value: unknown): string | null {
  if (value === undefined) return null;
  if (!isRecord(value)) return "evidence must be an object";
  const { comments } = value;
  const read =
    Array.isArray(comments) && comments.every((id) => isCount(id) && id > 0);
  const facts = {
    newComments: read ? comments.length : null,
    unresolved: value.unresolved,
    buildFailed: value.buildFailed,
    conflict: value.conflict,
  };
  return (read || comments === null) &&
    isHead(value.head) &&
    nullOr(isCount)(facts.unresolved) &&
    nullOr(isFlag)(facts.buildFailed) &&
    nullOr(isFlag)(facts.conflict) &&
    isGaps(value.gaps) &&
    explained({ ...facts, gaps: value.gaps })
    ? null
    : "evidence must give each of its facts or name why it is null";
}

/** The ids new since `mark`, and the mark the next round counts from. */
function newSince(
  comments: readonly number[] | null,
  mark: number | null,
  gap: RoundGap | undefined,
): Pick<RoundRecord, "newComments" | "seenComment"> & { gap?: RoundGap } {
  if (comments === null)
    return { newComments: null, seenComment: null, gap: gap ?? "not-read" };
  const seenComment = Math.max(mark ?? 0, ...comments);
  return mark === null
    ? { newComments: null, seenComment, gap: "no-earlier-round" }
    : {
        newComments: comments.filter((id) => id > mark).length,
        seenComment,
      };
}

/** A state's round records once `round`'s gate reported `observed`; nothing to change when it reported none. */
export function withObservedRound(
  s: { rounds: number; roundRecords?: readonly RoundRecord[] },
  observed: RoundObservation | undefined,
  at: string,
): { roundRecords?: RoundRecord[] } {
  return observed === undefined
    ? {}
    : {
        roundRecords: withRoundRecord(
          s.roundRecords ?? [],
          s.rounds,
          observed,
          at,
        ),
      };
}

/** `records` with `round`'s first observation added, bounded to the window; `records` itself when the round, or a later one, is already there. */
export function withRoundRecord(
  records: readonly RoundRecord[],
  round: number,
  observed: RoundObservation,
  at: string,
): RoundRecord[] {
  const last = records.at(-1);
  if (round < 1 || (last !== undefined && last.round >= round))
    return [...records];
  const mark =
    round === 1 ? 0 : last?.round === round - 1 ? last.seenComment : null;
  const { newComments: _gap, ...gaps } = observed.gaps;
  const { gap, ...counted } = newSince(
    observed.comments,
    mark,
    observed.gaps.newComments,
  );
  return [
    ...records,
    {
      round,
      head: observed.head,
      at,
      ...counted,
      unresolved: observed.unresolved,
      buildFailed: observed.buildFailed,
      conflict: observed.conflict,
      gaps: { ...gaps, ...(gap === undefined ? {} : { newComments: gap }) },
    },
  ].slice(-ROUND_RECORDS_WINDOW);
}
