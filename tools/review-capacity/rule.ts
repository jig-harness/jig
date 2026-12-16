/**
 * The candidate start limit: hold new pickups while the review queue is
 * both deep and old, and resume once it has drained, with a gap between the
 * two so a queue hovering at the limit does not flap. The rule's state at
 * any moment depends on the path the queue took, so it runs over the whole
 * series in time order:
 *
 * - holding: it resumes when no more than `resumeDepth` pieces of work wait;
 * - clear: it holds when at least `holdDepth` wait and the oldest has waited
 *   `holdAgeMs`, which can happen inside a stretch as the oldest ages;
 * - unknown: where the rows are not observed, and after such a stretch
 *   until the queue itself decides (deep and old enough to hold, or drained
 *   enough to resume): a gap never reads as a drained queue.
 *
 * The rule only ever reads the queue. Which decisions it may judge is the
 * replay's business (`replay.ts`), and it judges new pickups alone.
 */
import type { Interval } from "./episodes.ts";
import type { Segment } from "./timeline.ts";

export interface Rule {
  /** Hold when at least this many pieces of work wait for a person… */
  holdDepth: number;
  /** …and the oldest of them has waited at least this long. */
  holdAgeMs: number;
  /** Resume once no more than this many wait. */
  resumeDepth: number;
}

export type RuleState = "clear" | "hold" | "unknown";

export interface Span extends Interval {
  state: RuleState;
}

/** Whether the queue at `ms` is deep and old enough to hold. */
function deepAndOld(rule: Rule, segment: Segment, ms: number): boolean {
  return (
    segment.depth >= rule.holdDepth &&
    segment.oldestMs !== null &&
    ms - segment.oldestMs >= rule.holdAgeMs
  );
}

/** The rule's state at the start of `segment`, from its state before. */
export function nextState(
  rule: Rule,
  state: RuleState,
  segment: Segment,
): RuleState {
  if (!segment.observed) return "unknown";
  const drained = segment.depth <= rule.resumeDepth;
  if (state === "hold") return drained ? "clear" : "hold";
  if (deepAndOld(rule, segment, segment.fromMs)) return "hold";
  return state === "clear" || drained ? "clear" : "unknown";
}

/** When, inside a segment the rule is not holding in, the oldest wait grows old enough to hold. */
function ageCrossing(
  rule: Rule,
  state: RuleState,
  segment: Segment,
): number | null {
  if (state === "hold" || !segment.observed || segment.oldestMs === null)
    return null;
  if (segment.depth < rule.holdDepth) return null;
  const at = segment.oldestMs + rule.holdAgeMs;
  return at > segment.fromMs && at < segment.toMs ? at : null;
}

function push(
  out: Span[],
  fromMs: number,
  toMs: number,
  state: RuleState,
): void {
  if (toMs <= fromMs) return;
  const last = out.at(-1);
  if (last !== undefined && last.state === state && last.toMs === fromMs)
    last.toMs = toMs;
  else out.push({ fromMs, toMs, state });
}

/** The rule's state over a series of segments, oldest first, unknown until the queue first decides it. */
export function ruleSpans(rule: Rule, series: readonly Segment[]): Span[] {
  const out: Span[] = [];
  let state: RuleState = "unknown";
  for (const segment of series) {
    state = nextState(rule, state, segment);
    const crossing = ageCrossing(rule, state, segment);
    if (crossing === null) {
      push(out, segment.fromMs, segment.toMs, state);
      continue;
    }
    push(out, segment.fromMs, crossing, state);
    state = "hold";
    push(out, crossing, segment.toMs, state);
  }
  return out;
}

/** Why a rule cannot run: a reason, or `null` when it can. */
export function ruleProblem(rule: Rule): string | null {
  if (!Number.isInteger(rule.holdDepth) || rule.holdDepth < 1)
    return "the hold depth must be a whole number of at least 1";
  if (!Number.isInteger(rule.resumeDepth) || rule.resumeDepth < 0)
    return "the resume depth must be a whole number of at least 0";
  if (rule.resumeDepth >= rule.holdDepth)
    return "the resume depth must be below the hold depth, or the rule would flap";
  if (!(rule.holdAgeMs >= 0)) return "the hold age must be zero or more";
  return null;
}
