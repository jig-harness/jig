/**
 * The measures. Each is the share of changes that crossed a limit declared in
 * the protocol, so unfinished and unknown work has a place in it: a change is
 * `over`, `under`, `open` (unfinished and not over yet), `unknown` (the field
 * was not collected) or not applicable. A share is bounded, never a point:
 * the low bound counts open and unknown changes as not over, the high bound
 * as over.
 */
import type { Change, Evidence } from "./evidence.ts";
import type { Protocol } from "./protocol.ts";
import { parseMs } from "../../plugin/shared/time.ts";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export type Verdict = "over" | "under" | "open" | "unknown" | "na";
export type Kind = "rework" | "backlog";
export interface Measure {
  id: string;
  kind: Kind;
  label: string;
  judge(c: Change, p: Protocol, cut: number): Verdict;
}

export type Phase = "working" | "waiting" | "unknown";

/** Whether a change was being worked, or waiting for a person's first answer, at `at`. */
export function phase(c: Change, at: number): Phase {
  const asked = c.reviewRequestedAt;
  if (asked === undefined) return "unknown";
  if (asked === null || at < asked) return "working";
  const answered = c.firstAnswerAt;
  if (answered === undefined) return "unknown";
  return answered === null || at < answered ? "waiting" : "working";
}

const rest = (c: Change): Verdict => (c.ended === null ? "open" : "under");

/** A conflict in the given phase makes the change over; one whose phase is unknown leaves it unknown. */
function conflictIn(c: Change, want: "working" | "waiting"): Verdict {
  if (c.conflicts === undefined) return "unknown";
  const phases = c.conflicts.map((k) => phase(c, k.at));
  if (phases.includes(want)) return "over";
  if (phases.includes("unknown")) return "unknown";
  if (want === "waiting" && c.reviewRequestedAt === null) return "na";
  return rest(c);
}

function counted(value: number | undefined, over: boolean): Verdict {
  return value === undefined ? "unknown" : over ? "over" : "under";
}

export const MEASURES: readonly Measure[] = [
  {
    id: "conflict",
    kind: "rework",
    label: "conflict while being worked",
    judge: (c) => conflictIn(c, "working"),
  },
  {
    id: "late-rounds",
    kind: "rework",
    label: "late review rounds",
    judge: (c, p) => {
      const v = counted(c.rounds, (c.rounds ?? 0) > p.limits.lateRounds);
      return v === "under" ? rest(c) : v;
    },
  },
  {
    id: "interventions",
    kind: "rework",
    label: "unplanned interventions",
    judge: (c, p) => {
      const v = counted(
        c.interventions,
        (c.interventions ?? 0) >= p.limits.interventions,
      );
      return v === "under" ? rest(c) : v;
    },
  },
  {
    id: "conflict-waiting",
    kind: "backlog",
    label: "conflict while waiting for a person",
    judge: (c) => conflictIn(c, "waiting"),
  },
  {
    id: "slow-answer",
    kind: "backlog",
    label: "slow first answer",
    judge: (c, p, cut) => {
      const asked = c.reviewRequestedAt;
      if (asked === null) return "na";
      if (asked === undefined || c.firstAnswerAt === undefined)
        return "unknown";
      // A wait still open counts up to the cut.
      const end = c.firstAnswerAt ?? c.ended ?? cut;
      if (end - asked > p.limits.answerHours * HOUR) return "over";
      return c.firstAnswerAt === null && c.ended === null ? "open" : "under";
    },
  },
];

export interface Tally {
  over: number;
  under: number;
  open: number;
  unknown: number;
  /** Changes the measure applies to. */
  den: number;
}
export interface Interval {
  low: number;
  high: number;
}

export function tally(
  cs: readonly Change[],
  m: Measure,
  p: Protocol,
  cut: number,
): Tally {
  const t: Tally = { over: 0, under: 0, open: 0, unknown: 0, den: 0 };
  for (const c of cs) {
    const v = m.judge(c, p, cut);
    if (v === "na") continue;
    t[v] += 1;
    t.den += 1;
  }
  return t;
}
export const bounds = (t: Tally): Interval =>
  t.den === 0
    ? { low: 0, high: 0 }
    : { low: t.over / t.den, high: (t.over + t.open + t.unknown) / t.den };
/** The share of applicable changes whose verdict is known. */
export const coverage = (t: Tally): number =>
  t.den === 0 ? 1 : (t.over + t.under + t.open) / t.den;
/** The interval of (a - b): the smallest and largest the change could be. */
export const diff = (a: Interval, b: Interval): Interval => ({
  low: settle(a.low - b.high),
  high: settle(a.high - b.low),
});
/** Shares are compared against margins, so float noise (0.3 - 0.1) is rounded off. */
const settle = (x: number): number => Math.round(x * 1e9) / 1e9;

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2
    ? (s[mid] as number)
    : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

export interface Summary {
  rounds: { median: number | null; collected: number };
  /** A total over the changes collected: the median is nearly always 0. */
  interventions: { total: number; collected: number };
  /** The median covers answered changes only, so it hides the longest waits. */
  answer: {
    median: number | null;
    answered: number;
    asked: number;
    waiting: number;
    oldestWaitHours: number | null;
  };
}
const present = (xs: (number | undefined)[]): number[] =>
  xs.filter((x): x is number => x !== undefined);

/** What was collected, never what was not; waits still open are counted up to the cut. */
export function summarise(cs: readonly Change[], cut: number): Summary {
  const rounds = present(cs.map((c) => c.rounds));
  const interventions = present(cs.map((c) => c.interventions));
  const asked = cs.filter((c) => typeof c.reviewRequestedAt === "number");
  const answered = asked.filter((c) => typeof c.firstAnswerAt === "number");
  const waits = asked
    .filter((c) => c.firstAnswerAt === null && c.ended === null)
    .map((c) => (cut - (c.reviewRequestedAt as number)) / HOUR);
  return {
    rounds: { median: median(rounds), collected: rounds.length },
    interventions: {
      total: interventions.reduce((n, x) => n + x, 0),
      collected: interventions.length,
    },
    answer: {
      median: median(
        answered.map(
          (c) =>
            ((c.firstAnswerAt as number) - (c.reviewRequestedAt as number)) /
            HOUR,
        ),
      ),
      answered: answered.length,
      asked: asked.length,
      waiting: waits.length,
      oldestWaitHours: waits.length === 0 ? null : Math.max(...waits),
    },
  };
}

export interface Win {
  from: number;
  to: number;
  /** Whether the collector covered the whole window. */
  observed: boolean;
}

function covers(
  observed: Evidence["observed"],
  from: number,
  to: number,
): boolean {
  let at = from;
  for (const w of [...observed].sort((a, b) => a.from - b.from))
    if (w.from <= at) at = Math.max(at, w.to);
  return at >= to;
}

/**
 * Whole windows of `windowDays`, aligned on the protocol's `windowAnchor` so a
 * later cut adds windows and never moves one. They start at the first whole
 * window at or after the earliest observed instant and end at the last one
 * that closed by the cut: the first `baselineWindows` are the baseline, the
 * rest are judged. A change that started before the first window, or in the
 * window still open at the cut, is left out of the measures, and counted.
 */
export function tile(
  ev: Evidence,
  p: Protocol,
): { baseline: Win[]; judged: Win[]; leftOut: number; notYet: number } {
  const width = p.windowDays * DAY;
  const anchor = parseMs(p.windowAnchor);
  const earliest = Math.min(...ev.observed.map((w) => w.from));
  const first = anchor + Math.ceil((earliest - anchor) / width) * width;
  const n = Number.isFinite(first)
    ? Math.max(0, Math.floor((ev.cut - first) / width))
    : 0;
  const all = Array.from({ length: n }, (_, i): Win => {
    const from = first + i * width;
    const to = from + width;
    return { from, to, observed: covers(ev.observed, from, to) };
  });
  const end = first + n * width;
  return {
    baseline: all.slice(0, p.baselineWindows),
    judged: all.slice(p.baselineWindows),
    leftOut: ev.changes.filter((c) => c.started < first).length,
    notYet:
      end < ev.cut
        ? ev.changes.filter((c) => c.started >= Math.max(first, end)).length
        : 0,
  };
}

/** The changes that started in a window (one starting at the cut joins the last). */
export const startedIn = (
  cs: readonly Change[],
  w: Win,
  cut: number,
): Change[] =>
  cs.filter((c) => {
    const at = Math.min(c.started, cut - 1);
    return at >= w.from && at < w.to;
  });
