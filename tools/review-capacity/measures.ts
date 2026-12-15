/**
 * One queue's waits over a window, in figures: how deep it was at the start,
 * at the end and at its peak (on both bounds), how old its oldest open wait
 * was at the end, how much waiting fell inside the window, how fast waits
 * arrived and cleared (over the window and over its last week), who or what
 * cleared them, and the same by cause. A wait open at the start counts from
 * the start, and one still open at the end counts to the end and is
 * reported as unfinished, so neither edge drops open work.
 */
import { actOfNeed } from "../../plugin/shared/acts.ts";
import type { WindowCoverage } from "./coverage.ts";
import {
  type ClosedBy,
  type Episode,
  type Interval,
  type LostCause,
  openAt,
  overlapMs,
  quantile,
  shown,
  workKey,
} from "./episodes.ts";
import { subtracted, totalMs } from "./intervals.ts";
import type { Step } from "./timeline.ts";

export const DAY_MS = 86_400_000;
const RECENT_MS = 7 * DAY_MS;

/** A count with its median and 90th percentile. */
export interface Spread {
  count: number;
  medianMs: number | null;
  p90Ms: number | null;
}

export function spread(values: readonly number[]): Spread {
  return {
    count: values.length,
    medianMs: quantile(values, 0.5),
    p90Ms: quantile(values, 0.9),
  };
}

export interface CauseRow {
  cause: string;
  /** What a person does about it. */
  act: string;
  source: Episode["source"];
  /** Waits that overlap the window. */
  waits: number;
  /** Their time inside the window. */
  waitMs: number;
  /** Who or what cleared them: waits that ended inside the window, each whole. */
  clearedBy: Partial<Record<ClosedBy, number>>;
  /** Waits that ended inside the window, each whole. */
  ended: Spread;
  /** Waits still open at the window's end. */
  open: number;
  /** How long the oldest of those had waited at the end. */
  oldestOpenMs: number | null;
}

export interface LostRow {
  cause: LostCause;
  count: number;
  /** How long those pull requests had been ready before it was lost. */
  readyMs: number;
  /** How long the re-drives that followed ran. */
  redriveMs: number;
}

export interface DepthFigures {
  atStart: number;
  atEnd: number;
  peak: number;
  /** The time-weighted mean over the window. */
  mean: number;
}

export interface OldestWait {
  work: string;
  cause: string;
  ageMs: number;
  /** The wait may be older: its start is bounded, not seen. */
  mayBeOlder: boolean;
}

export interface QueueMeasures {
  queue: string;
  coverage: WindowCoverage;
  observed: DepthFigures;
  upper: DepthFigures;
  oldestAtEnd: OldestWait | null;
  waitMs: number;
  alreadyWaiting: number;
  unfinished: number;
  arrivals: number;
  clearances: number;
  recentArrivals: number;
  recentClearances: number;
  days: number;
  recentDays: number;
  clearedBy: Partial<Record<ClosedBy, number>>;
  ended: Spread;
  byCause: CauseRow[];
  operations: CauseRow[];
  lost: LostRow[];
  /** Merges no seen ready wait led to, inside the window. */
  unseenMerges: number;
  /** Ready pull requests begun by the window's end with no end seen and nothing to say they still wait, and how long ago the oldest began. */
  endsUnseen: { count: number; oldestMs: number | null };
  /** Waits whose start is bounded rather than seen. */
  startsBounded: number;
  /** Waits whose end is bounded rather than seen. */
  endsBounded: number;
  reopens: number;
}

export interface MeasureInput {
  queue: string;
  /** The queue's counted waits: review waits in the study's scope. */
  counted: readonly Episode[];
  /** The queue's operations needs, reported beside it. */
  operations: readonly Episode[];
  steps: { observed: readonly Step[]; upper: readonly Step[] };
  coverage: WindowCoverage;
  window: Interval;
}

const inside = (ms: number | null, window: Interval) =>
  ms !== null && ms >= window.fromMs && ms < window.toMs;

function depthAt(
  episodes: readonly Episode[],
  ms: number,
  upper: boolean,
): number {
  const works = new Set<string>();
  for (const e of episodes) {
    const openMs = upper
      ? (e.earliestOpenMs ?? Number.NEGATIVE_INFINITY)
      : e.openMs;
    if (
      openMs <= ms &&
      (e.closeMs === null || e.closeMs > ms) &&
      (upper || shown(e))
    )
      works.add(workKey(e));
  }
  return works.size;
}

/** Depth over the stretches the rows observe in `window`: an unobserved stretch is never counted as empty. */
function depthFigures(
  episodes: readonly Episode[],
  steps: readonly Step[],
  window: Interval,
  upper: boolean,
  gaps: readonly Interval[],
): DepthFigures {
  let peak = 0;
  let weighted = 0;
  let total = 0;
  steps.forEach((step, i) => {
    const fromMs = Math.max(step.ms, window.fromMs);
    const toMs = Math.min(steps[i + 1]?.ms ?? window.toMs, window.toMs);
    if (toMs <= fromMs) return;
    const seen = totalMs(subtracted([{ fromMs, toMs }], gaps));
    if (seen === 0) return;
    peak = Math.max(peak, step.depth);
    weighted += step.depth * seen;
    total += seen;
  });
  return {
    atStart: depthAt(episodes, window.fromMs, upper),
    atEnd: depthAt(episodes, window.toMs, upper),
    peak,
    mean: total === 0 ? 0 : weighted / total,
  };
}

function oldestAtEnd(
  episodes: readonly Episode[],
  window: Interval,
): OldestWait | null {
  const open = episodes.filter((e) => shown(e) && openAt(e, window.toMs));
  const oldest = open.sort((a, b) => a.openMs - b.openMs)[0];
  if (oldest === undefined) return null;
  return {
    work: workKey(oldest),
    cause: oldest.cause,
    ageMs: window.toMs - oldest.openMs,
    mayBeOlder: oldest.earliestOpenMs !== oldest.openMs,
  };
}

function actOf(episode: Episode): string {
  if (episode.source === "need") return actOfNeed({ cause: episode.cause });
  if (episode.cause === "merge-now") return "Merge";
  return episode.cause === "approve-first" ? "Approve" : "Approve or merge";
}

function causeRow(
  cause: string,
  waits: readonly Episode[],
  window: Interval,
): CauseRow {
  const open = waits.filter(
    (e) => e.closeMs === null || e.closeMs > window.toMs,
  );
  const first = waits[0] as Episode;
  const oldest = open.reduce(
    (min, e) => Math.min(min, e.openMs),
    Number.POSITIVE_INFINITY,
  );
  return {
    cause,
    act: actOf(first),
    source: first.source,
    waits: waits.length,
    waitMs: waits.reduce((sum, e) => sum + overlapMs(e, window), 0),
    clearedBy: clearedBy(waits.filter((e) => inside(e.closeMs, window))),
    ended: spread(
      waits
        .filter((e) => inside(e.closeMs, window))
        .map((e) => (e.closeMs as number) - e.openMs),
    ),
    open: open.length,
    oldestOpenMs: open.length === 0 ? null : window.toMs - oldest,
  };
}

/** The waits overlapping `window`, grouped by cause, most waiting first. */
export function byCause(
  episodes: readonly Episode[],
  window: Interval,
): CauseRow[] {
  const groups = new Map<string, Episode[]>();
  for (const e of episodes) {
    if (!shown(e) || overlapMs(e, window) <= 0) continue;
    const key = `${e.source} ${e.cause}`;
    const group = groups.get(key) ?? [];
    group.push(e);
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((waits) => causeRow((waits[0] as Episode).cause, waits, window))
    .sort((a, b) => b.waitMs - a.waitMs);
}

/** Readiness lost inside `window`, by cause. */
export function lostReadiness(
  episodes: readonly Episode[],
  window: Interval,
): LostRow[] {
  const rows = new Map<LostCause, LostRow>();
  for (const e of episodes) {
    if (e.closedBy !== "lost readiness" || !inside(e.closeMs, window)) continue;
    const cause = e.lostCause ?? "other";
    const row = rows.get(cause) ?? {
      cause,
      count: 0,
      readyMs: 0,
      redriveMs: 0,
    };
    row.count++;
    row.readyMs += (e.closeMs as number) - e.openMs;
    row.redriveMs += e.redriveMs ?? 0;
    rows.set(cause, row);
  }
  return [...rows.values()].sort((a, b) => b.count - a.count);
}

function clearedBy(
  closed: readonly Episode[],
): Partial<Record<ClosedBy, number>> {
  const counts: Partial<Record<ClosedBy, number>> = {};
  for (const e of closed)
    if (e.closedBy !== null) counts[e.closedBy] = (counts[e.closedBy] ?? 0) + 1;
  return counts;
}

/** One queue's figures over `window`. */
export function queueMeasures(input: MeasureInput): QueueMeasures {
  const { window } = input;
  const counted = input.counted.filter(shown);
  const endless = input.counted.filter(
    (e) => e.endUnseen === true && e.openMs < window.toMs,
  );
  const closed = counted.filter((e) => inside(e.closeMs, window));
  const recentFrom = Math.max(window.fromMs, window.toMs - RECENT_MS);
  return {
    queue: input.queue,
    coverage: input.coverage,
    observed: depthFigures(
      input.counted,
      input.steps.observed,
      window,
      false,
      input.coverage.gaps,
    ),
    upper: depthFigures(
      input.counted,
      input.steps.upper,
      window,
      true,
      input.coverage.gaps,
    ),
    oldestAtEnd: oldestAtEnd(counted, window),
    waitMs: counted.reduce((sum, e) => sum + overlapMs(e, window), 0),
    alreadyWaiting: counted.filter(
      (e) => e.openMs < window.fromMs && overlapMs(e, window) > 0,
    ).length,
    unfinished: counted.filter((e) => openAt(e, window.toMs)).length,
    arrivals: counted.filter((e) => inside(e.openMs, window)).length,
    clearances: closed.length,
    recentArrivals: counted.filter(
      (e) => inside(e.openMs, window) && e.openMs >= recentFrom,
    ).length,
    recentClearances: closed.filter((e) => (e.closeMs as number) >= recentFrom)
      .length,
    days: (window.toMs - window.fromMs) / DAY_MS,
    recentDays: (window.toMs - recentFrom) / DAY_MS,
    clearedBy: clearedBy(closed),
    ended: spread(closed.map((e) => (e.closeMs as number) - e.openMs)),
    byCause: byCause(counted, window),
    operations: byCause(input.operations, window),
    lost: lostReadiness(counted, window),
    unseenMerges: input.counted.filter(
      (e) => e.unseen === true && inside(e.closeMs, window),
    ).length,
    endsUnseen: {
      count: endless.length,
      oldestMs:
        endless.length === 0
          ? null
          : window.toMs -
            endless.reduce(
              (min, e) => Math.min(min, e.openMs),
              Number.POSITIVE_INFINITY,
            ),
    },
    startsBounded: counted.filter(
      (e) => overlapMs(e, window) > 0 && e.earliestOpenMs !== e.openMs,
    ).length,
    endsBounded: closed.filter((e) => e.closeBounded).length,
    reopens: counted.reduce(
      (sum, e) => sum + (overlapMs(e, window) > 0 ? e.reopens : 0),
      0,
    ),
  };
}
