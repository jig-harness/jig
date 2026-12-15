/**
 * What a start limit would have done, replayed over the queue as it really
 * went. The rule runs over both bounds of the queue (`timeline.ts`): where
 * even the observed queue holds, a new pickup would have waited; where even
 * the upper bound is clear, it would have started; anywhere else, and
 * wherever the rows are not observed, the answer is unknown. A person's
 * release lets pickups start whatever the rule says, lifts a hold already
 * on when the release starts, and cuts the rule's hold spans, as resuming a
 * paused line does today.
 *
 * The replay changes nothing and proves nothing about time: the queue it
 * reads is the one that followed the starts that really happened, and a
 * held start would have changed what came after it.
 */
import {
  type Decision,
  isNewPickup,
  type NewPickup,
  PRESERVED_KINDS,
  type PreservedKind,
} from "./decisions.ts";
import type { Interval } from "./episodes.ts";
import { cutsWithin, holding, merged, totalMs } from "./intervals.ts";
import { type Rule, ruleSpans, type Span } from "./rule.ts";
import type { Segment } from "./timeline.ts";

export type Verdict = "start" | "wait" | "unknown" | "released";

export interface VerdictSpan extends Interval {
  verdict: Verdict;
}

export interface Judged {
  pickup: NewPickup;
  verdict: Verdict;
  /** For a pickup that would wait: until the observed queue's hold lifts, at least. */
  waitLeastMs: number | null;
  /** For a pickup that would wait: until the upper bound's hold lifts; `null` when it does not lift within the window. */
  waitMostMs: number | null;
}

export interface Replay {
  rule: Rule;
  judged: Judged[];
  /** Over the window: when new pickups would have waited, started, or nobody can tell. */
  spans: VerdictSpan[];
  /** Starts the rule never judges, by kind, that came while it would have held. */
  preservedWhileHeld: Record<PreservedKind, number>;
}

export interface ReplayInput {
  rule: Rule;
  observed: readonly Segment[];
  upper: readonly Segment[];
  /** Whether the upper series bounds the queue: not when waits open before the rows began may never show in them. */
  upperBounds: boolean;
  decisions: readonly Decision[];
  releases: readonly Interval[];
  window: Interval;
}

function stateAt(spans: readonly Span[], ms: number): Span["state"] {
  return holding(spans, ms)?.state ?? "unknown";
}

function verdictOf(
  low: Span["state"],
  high: Span["state"],
  upperBounds: boolean,
): VerdictSpan["verdict"] {
  if (low === "hold") return "wait";
  return upperBounds && high === "clear" ? "start" : "unknown";
}

/** The verdict a new pickup would have met over `window`, from the rule's spans on both bounds, and a person's releases. */
export function verdictSpans(
  low: readonly Span[],
  high: readonly Span[],
  window: Interval,
  upperBounds: boolean,
  releases: readonly Interval[] = [],
): VerdictSpan[] {
  const released = merged(releases);
  const sorted = cutsWithin(
    window,
    [...low, ...high, ...released].flatMap((span) => [span.fromMs, span.toMs]),
  );
  const out: VerdictSpan[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const fromMs = sorted[i - 1] as number;
    const toMs = sorted[i] as number;
    const verdict =
      holding(released, fromMs) !== undefined
        ? "released"
        : verdictOf(stateAt(low, fromMs), stateAt(high, fromMs), upperBounds);
    const last = out.at(-1);
    if (last?.verdict === verdict && last.toMs === fromMs) last.toMs = toMs;
    else out.push({ fromMs, toMs, verdict });
  }
  return out;
}

function judge(
  pickup: NewPickup,
  spans: readonly VerdictSpan[],
  releases: readonly Interval[],
): Judged {
  const none = { pickup, waitLeastMs: null, waitMostMs: null };
  if (holding(releases, pickup.ms) !== undefined)
    return { ...none, verdict: "released" };
  const span = holding(spans, pickup.ms);
  if (span === undefined) return { ...none, verdict: "unknown" };
  if (span.verdict !== "wait") return { ...none, verdict: span.verdict };
  const lifts = spans.find(
    (s) =>
      s.fromMs >= span.toMs &&
      (s.verdict === "start" || s.verdict === "released"),
  );
  return {
    pickup,
    verdict: "wait",
    waitLeastMs: span.toMs - pickup.ms,
    waitMostMs: lifts === undefined ? null : lifts.fromMs - pickup.ms,
  };
}

function preservedWhileHeld(
  decisions: readonly Decision[],
  spans: readonly VerdictSpan[],
): Record<PreservedKind, number> {
  const counts = Object.fromEntries(
    PRESERVED_KINDS.map((k) => [k, 0]),
  ) as Record<PreservedKind, number>;
  for (const decision of decisions) {
    if (isNewPickup(decision)) continue;
    if (holding(spans, decision.ms)?.verdict === "wait")
      counts[decision.kind]++;
  }
  return counts;
}

/** The rule replayed over one queue's bounds, judging its new pickups in `window`. */
export function replay(input: ReplayInput): Replay {
  const low = ruleSpans(input.rule, input.observed);
  const high = ruleSpans(input.rule, input.upper);
  // A person's releases come from several sources in any order and may overlap; the lookup needs them sorted and disjoint.
  const releases = merged(input.releases);
  const spans = verdictSpans(
    low,
    high,
    input.window,
    input.upperBounds,
    releases,
  );
  const inWindow = input.decisions.filter(
    (d) => d.ms >= input.window.fromMs && d.ms < input.window.toMs,
  );
  return {
    rule: input.rule,
    judged: inWindow
      .filter(isNewPickup)
      .map((pickup) => judge(pickup, spans, releases)),
    spans,
    preservedWhileHeld: preservedWhileHeld(inWindow, spans),
  };
}

/** A replay in figures, for comparing rules. */
export interface ReplaySummary {
  rule: Rule;
  pickups: number;
  wait: number;
  start: number;
  unknown: number;
  released: number;
  /** Separate stretches in which new pickups would have waited, over every queue. */
  holds: number;
  /** Their length, added over every queue. */
  holdMs: number;
  /** How long nobody can tell, added over every queue. */
  unknownMs: number;
  /** The sum, over pickups that would have waited, of how long at least. */
  waitedLeastMs: number;
}

function verdictMs(
  spans: readonly VerdictSpan[],
  verdict: VerdictSpan["verdict"],
): Interval[] {
  return spans.filter((s) => s.verdict === verdict);
}

/** Several replays' figures added together, as for one rule over every queue. */
export function summary(rule: Rule, replays: readonly Replay[]): ReplaySummary {
  const judged = replays.flatMap((r) => r.judged);
  const count = (verdict: Verdict) =>
    judged.filter((j) => j.verdict === verdict).length;
  const holds = replays.flatMap((r) => verdictMs(r.spans, "wait"));
  return {
    rule,
    pickups: judged.length,
    wait: count("wait"),
    start: count("start"),
    unknown: count("unknown"),
    released: count("released"),
    holds: holds.length,
    holdMs: totalMs(holds),
    unknownMs: totalMs(replays.flatMap((r) => verdictMs(r.spans, "unknown"))),
    waitedLeastMs: judged.reduce((sum, j) => sum + (j.waitLeastMs ?? 0), 0),
  };
}
