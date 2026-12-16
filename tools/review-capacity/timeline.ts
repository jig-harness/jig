/**
 * A queue's depth over time: how many pieces of work wait at once (one per
 * pull request or item, however many waits it has open), and since when the
 * oldest open wait has waited. Two series bound the queue the rows imply:
 *
 * - `observed` counts each wait the rows show, from when they show it began;
 * - `upper` counts each from the earliest it may have begun, including the
 *   merges no row showed waiting and ready pull requests with no end seen,
 *   and ages a wait nothing bounds as older than any limit.
 *
 * The queue as it was lies between them wherever the rows are observed.
 */
import { type Episode, type Interval, shown, workKey } from "./episodes.ts";
import { cutsWithin, holding } from "./intervals.ts";

export type Bound = "observed" | "upper";

/** The queue from `ms` until the next step. */
export interface Step {
  ms: number;
  depth: number;
  /** When the oldest open wait began; `-Infinity` when nothing bounds it, `null` when nothing waits. */
  oldestMs: number | null;
}

interface Change {
  ms: number;
  work: string;
  id: number;
  since: number;
  delta: 1 | -1;
}

function span(episode: Episode, bound: Bound, startMs: number): Interval {
  const toMs = episode.closeMs ?? Number.POSITIVE_INFINITY;
  if (bound === "upper")
    return { fromMs: episode.earliestOpenMs ?? startMs, toMs };
  return shown(episode)
    ? { fromMs: episode.openMs, toMs }
    : { fromMs: toMs, toMs };
}

function since(episode: Episode, bound: Bound): number {
  if (bound === "observed") return episode.openMs;
  return episode.earliestOpenMs ?? Number.NEGATIVE_INFINITY;
}

function changes(
  episodes: readonly Episode[],
  bound: Bound,
  window: Interval,
): Change[] {
  const out: Change[] = [];
  episodes.forEach((episode, id) => {
    const { fromMs, toMs } = span(episode, bound, window.fromMs);
    if (toMs <= fromMs || toMs <= window.fromMs || fromMs >= window.toMs)
      return;
    const base = { work: workKey(episode), id, since: since(episode, bound) };
    out.push({ ...base, ms: Math.max(fromMs, window.fromMs), delta: 1 });
    if (toMs < window.toMs) out.push({ ...base, ms: toMs, delta: -1 });
  });
  return out.sort((a, b) => a.ms - b.ms);
}

class OpenSet {
  private readonly works = new Map<string, number>();
  private readonly starts = new Map<number, number>();

  apply(change: Change): void {
    const count = (this.works.get(change.work) ?? 0) + change.delta;
    if (count > 0) this.works.set(change.work, count);
    else this.works.delete(change.work);
    if (change.delta > 0) this.starts.set(change.id, change.since);
    else this.starts.delete(change.id);
  }

  step(ms: number): Step {
    let oldestMs: number | null = null;
    for (const start of this.starts.values())
      if (oldestMs === null || start < oldestMs) oldestMs = start;
    return { ms, depth: this.works.size, oldestMs };
  }
}

/** The queue's steps over `window`, the first at its start. */
export function depthSteps(
  episodes: readonly Episode[],
  bound: Bound,
  window: Interval,
): Step[] {
  const open = new OpenSet();
  const steps: Step[] = [];
  const all = changes(episodes, bound, window);
  let at = 0;
  for (const ms of [window.fromMs, ...new Set(all.map((c) => c.ms))]) {
    if (steps.length > 0 && ms <= window.fromMs) continue;
    while (at < all.length && (all[at] as Change).ms <= ms)
      open.apply(all[at++] as Change);
    steps.push(open.step(ms));
  }
  return steps;
}

/** The queue as one series holds it from `fromMs` until `toMs`, and whether the rows are observed there. */
export interface Segment extends Interval {
  depth: number;
  oldestMs: number | null;
  observed: boolean;
}

/** `steps` cut wherever the queue or its observation changes, over `window`. */
export function segments(
  steps: readonly Step[],
  observed: readonly Interval[],
  window: Interval,
): Segment[] {
  const sorted = cutsWithin(window, [
    ...steps.map((step) => step.ms),
    ...observed.flatMap((stretch) => [stretch.fromMs, stretch.toMs]),
  ]);
  const out: Segment[] = [];
  let index = 0;
  for (let i = 1; i < sorted.length; i++) {
    const fromMs = sorted[i - 1] as number;
    while (index + 1 < steps.length && (steps[index + 1] as Step).ms <= fromMs)
      index++;
    const current = steps[index];
    const step =
      current !== undefined && current.ms <= fromMs ? current : undefined;
    out.push({
      fromMs,
      toMs: sorted[i] as number,
      depth: step?.depth ?? 0,
      oldestMs: step?.oldestMs ?? null,
      observed: holding(observed, fromMs) !== undefined,
    });
  }
  return out;
}
