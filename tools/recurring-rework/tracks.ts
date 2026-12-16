/**
 * One measure over the judged windows: each window's state against the
 * pooled baseline, and the warning that follows from the states.
 *
 * A window is judged on like-for-like terms only: each workload stratum's
 * share is reweighted to the baseline's mix, so a shift toward a workload
 * that always conflicts more is reported as mix and never as deterioration.
 * The unreweighted change is printed beside it.
 *
 * Streaks: `worse` adds to the worse streak and ends the clear one, `clear`
 * the reverse, `steady` ends both, and every other state leaves both as they
 * are, so missing data never warns and never recovers.
 */
import type { Change } from "./evidence.ts";
import {
  bounds,
  coverage,
  diff,
  type Interval,
  type Kind,
  type Measure,
  summarise,
  type Summary,
  startedIn,
  type Tally,
  tally,
  type Win,
} from "./measures.ts";
import type { Protocol } from "./protocol.ts";

export type State =
  | "worse"
  | "clear"
  | "steady"
  | "undecided"
  | "sparse"
  | "incomparable"
  | "unavailable";

export interface Ctx {
  p: Protocol;
  cut: number;
  baseline: Win[];
  judged: Win[];
  /** Changes that started before the first whole window, left out of the measures. */
  leftOut: number;
  /** Changes that started in the window still open at the cut, left out too. */
  notYet: number;
}
export interface WinResult {
  from: number;
  to: number;
  tally: Tally;
  bounds: Interval;
  coverage: number;
  state: State;
  /** Why the window is unavailable. */
  why?: string;
  /** The change from the baseline as measured, and like for like. */
  raw?: Interval;
  like?: Interval;
  /** The smaller of the baseline's and the window's share of changes in workloads both have enough of. */
  comparable?: number;
  summary: Summary;
}
/** One stretch of warning: the first and the latest window that showed it. */
export interface Episode {
  from: number;
  to: number;
}
export interface Track {
  measure: string;
  kind: Kind;
  label: string;
  baseline: {
    tally: Tally;
    bounds: Interval;
    coverage: number;
    why: string | null;
    summary: Summary;
  };
  windows: WinResult[];
  status: "none" | "warning" | "recovered";
  first?: number;
  lastWorse?: number;
  /** Each stretch of warning, by window start; recoveries lie between them. */
  episodes: Episode[];
  raisedAt?: number;
  /** How many times it warned again after recovering. */
  returns: number;
  /** Indexes of the judged windows that were worse. */
  worse: number[];
  latest: State | "none";
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/**
 * The window's change against the baseline, workload by workload, weighted by
 * the baseline's mix. A workload counts only where both have enough changes.
 * `comparable` is the smaller of two shares: the baseline's changes in the
 * workloads used, and the window's. Work the baseline never saw lowers the
 * second, so a window cannot read as clear on a sliver of familiar work.
 */
function likeForLike(
  win: Change[],
  base: Change[],
  baseTally: Tally,
  winTally: Tally,
  m: Measure,
  ctx: Ctx,
) {
  const { p, cut } = ctx;
  const sum = (a: Interval, b: Interval, w: number): Interval => ({
    low: a.low + w * b.low,
    high: a.high + w * b.high,
  });
  const strata = [...new Set([...base, ...win].map((c) => c.workload))].map(
    (s) => ({
      w: tally(
        win.filter((c) => c.workload === s),
        m,
        p,
        cut,
      ),
      b: tally(
        base.filter((c) => c.workload === s),
        m,
        p,
        cut,
      ),
    }),
  );
  const used = strata.filter(
    (s) => s.w.den >= p.minPerStratum && s.b.den >= p.minPerStratum,
  );
  const baseUsed = used.reduce((n, s) => n + s.b.den, 0);
  const winUsed = used.reduce((n, s) => n + s.w.den, 0);
  const share = (n: number, of: number) => (of === 0 ? 0 : n / of);
  const comparable = Math.min(
    share(baseUsed, baseTally.den),
    share(winUsed, winTally.den),
  );
  let w: Interval = { low: 0, high: 0 };
  let b: Interval = { low: 0, high: 0 };
  for (const s of used) {
    w = sum(w, bounds(s.w), s.b.den / baseUsed);
    b = sum(b, bounds(s.b), s.b.den / baseUsed);
  }
  return { comparable, like: diff(w, b) };
}

/** Why a window cannot be judged at all, if it cannot. */
function unavailableWhy(
  w: Win,
  t: Tally,
  baseWhy: string | null,
  p: Protocol,
): string | null {
  if (baseWhy !== null) return baseWhy;
  if (!w.observed) return "the window was not fully observed";
  if (coverage(t) >= p.coverageFloor) return null;
  return `coverage ${pct(coverage(t))} is under the floor ${pct(p.coverageFloor)}`;
}

/** The like-for-like change against the margins: only it may warn. */
function stateOf(like: Interval, p: Protocol): State {
  if (like.low >= p.worseMargin) return "worse";
  if (like.high <= p.recoveryMargin) return "clear";
  return like.high < p.worseMargin ? "steady" : "undecided";
}

function judgeWindow(
  w: Win,
  win: Change[],
  base: Change[],
  bt: Tally,
  baseWhy: string | null,
  m: Measure,
  ctx: Ctx,
): WinResult {
  const { p, cut } = ctx;
  const t = tally(win, m, p, cut);
  const result: WinResult = {
    from: w.from,
    to: w.to,
    tally: t,
    bounds: bounds(t),
    coverage: coverage(t),
    state: "unavailable",
    summary: summarise(win, cut),
  };
  const why = unavailableWhy(w, t, baseWhy, p);
  if (why !== null) return { ...result, why };
  if (t.den < p.minSample) return { ...result, state: "sparse" };
  result.raw = diff(result.bounds, bounds(bt));
  const { comparable, like } = likeForLike(win, base, bt, t, m, ctx);
  result.comparable = comparable;
  if (comparable < p.minComparable) return { ...result, state: "incomparable" };
  return { ...result, like, state: stateOf(like, p) };
}

interface Run {
  worse: number;
  clear: number;
  warning: boolean;
  /** Where the current worse streak began. */
  from: number;
}
type Followed = Pick<
  Track,
  | "status"
  | "first"
  | "lastWorse"
  | "episodes"
  | "raisedAt"
  | "returns"
  | "worse"
  | "latest"
>;

/** Streaks: worse and clear each end the other, steady ends both, the rest leave both. */
function count(run: Run, w: WinResult): void {
  if (w.state === "worse") {
    if (run.worse === 0) run.from = w.from;
    run.worse += 1;
    run.clear = 0;
  } else if (w.state === "clear") {
    run.clear += 1;
    run.worse = 0;
  } else if (w.state === "steady") {
    run.worse = 0;
    run.clear = 0;
  }
}

/** The streak has reached the warning count: raise the warning, or raise it again after a recovery. */
function raise(run: Run, out: Followed, w: WinResult): void {
  run.warning = true;
  if (out.first !== undefined) out.returns += 1;
  out.first ??= run.from;
  out.raisedAt ??= w.to;
  out.lastWorse = w.from;
  out.episodes.push({ from: run.from, to: w.from });
}

/** One window: update the streaks, then warn or recover. */
function advance(run: Run, out: Followed, w: WinResult, p: Protocol): void {
  count(run, w);
  if (!run.warning) {
    if (run.worse >= p.warnWindows) raise(run, out, w);
  } else if (w.state === "worse") {
    out.lastWorse = w.from;
    (out.episodes.at(-1) as Episode).to = w.from;
  } else if (run.clear >= p.recoverWindows)
    Object.assign(run, { warning: false, worse: 0, clear: 0 });
}

/** Apply the streak rules to the states, oldest first. */
function follow(windows: WinResult[], p: Protocol): Followed {
  const out: Followed = {
    status: "none",
    returns: 0,
    episodes: [],
    worse: windows.flatMap((w, i) => (w.state === "worse" ? [i] : [])),
    latest: windows.at(-1)?.state ?? "none",
  };
  const run: Run = { worse: 0, clear: 0, warning: false, from: 0 };
  for (const w of windows) advance(run, out, w, p);
  out.status =
    out.first === undefined ? "none" : run.warning ? "warning" : "recovered";
  return out;
}

export function judgeMeasure(cs: Change[], m: Measure, ctx: Ctx): Track {
  const { p, cut } = ctx;
  const base = ctx.baseline.flatMap((w) => startedIn(cs, w, cut));
  const bt = tally(base, m, p, cut);
  const why =
    ctx.baseline.length < p.baselineWindows ||
    ctx.baseline.some((w) => !w.observed)
      ? "the evidence holds fewer whole windows than the baseline needs, or the baseline was not fully observed"
      : bt.den < p.minSample
        ? `the baseline holds ${bt.den} changes, under the minimum ${p.minSample}`
        : coverage(bt) < p.coverageFloor
          ? `baseline coverage ${pct(coverage(bt))} is under the floor ${pct(p.coverageFloor)}`
          : null;
  const windows = ctx.judged.map((w) =>
    judgeWindow(w, startedIn(cs, w, cut), base, bt, why, m, ctx),
  );
  return {
    measure: m.id,
    kind: m.kind,
    label: m.label,
    baseline: {
      tally: bt,
      bounds: bounds(bt),
      coverage: coverage(bt),
      why,
      summary: summarise(base, cut),
    },
    windows,
    ...follow(windows, p),
  };
}
