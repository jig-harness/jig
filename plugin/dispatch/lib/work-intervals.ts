/**
 * A piece of work's time as the line carries it (`WorkInterval`): what each
 * tick saw it doing, folded onto the intervals the line before held. The
 * list has no holes. A stretch no tick observed is `unknown`, whatever the
 * ticks on each side of it saw: not being looked at is not a stall.
 */
import { parseMs } from "../../shared/time.ts";
import type {
  LineWork,
  WorkActivity,
  WorkInterval,
} from "./line-evidence-contract.ts";

/** The most intervals one piece of work lists. */
export const MAX_INTERVALS = 60;

/** `intervals` with its last one ended at `at`; one that would have no length is left out. */
function closedAt(
  intervals: readonly WorkInterval[],
  at: string,
): WorkInterval[] {
  const last = intervals.at(-1);
  const before = intervals.slice(0, -1);
  return last === undefined || last.from === at
    ? before
    : [...before, { ...last, to: last.to ?? at }];
}

/** `intervals` with its last one ended at `at` and one of `kind` begun there; the same one goes on when it was of that kind. */
function turned(
  intervals: readonly WorkInterval[],
  kind: WorkActivity,
  at: string,
): WorkInterval[] {
  const closed = closedAt(intervals, at);
  const previous = closed.at(-1);
  return previous?.kind === kind && previous.to === at
    ? [...closed.slice(0, -1), { ...previous, to: null }]
    : [...closed, { kind, from: at, to: null }];
}

/**
 * The intervals once a tick at `at` saw the work doing `kind`. `boundMs` is
 * how far apart two ticks may be and still have the time between them count
 * as observed.
 */
export function foldIntervals(
  before:
    | Pick<LineWork, "intervals" | "intervalsOmitted" | "observedAt">
    | undefined,
  kind: WorkActivity,
  at: string,
  boundMs: number,
): Pick<LineWork, "intervals" | "intervalsOmitted"> {
  if (before === undefined || before.intervals.length === 0)
    return {
      intervals: [{ kind, from: at, to: null }],
      intervalsOmitted: false,
    };
  const sinceMs = parseMs(at) - parseMs(before.observedAt);
  // A tick that wrote out of turn adds nothing to a newer one's history.
  if (!(sinceMs >= 0))
    return {
      intervals: before.intervals,
      intervalsOmitted: before.intervalsOmitted,
    };
  const observed =
    sinceMs > boundMs
      ? turned(before.intervals, "unknown", before.observedAt)
      : before.intervals;
  const intervals = turned(observed, kind, at);
  return {
    intervals: intervals.slice(-MAX_INTERVALS),
    intervalsOmitted:
      before.intervalsOmitted || intervals.length > MAX_INTERVALS,
  };
}
