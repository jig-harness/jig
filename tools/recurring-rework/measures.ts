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

type Phase = "working" | "waiting" | "unknown";

/** Whether a change was being worked, or waiting for a person's first answer, at `at`. */
function phase(c: Change, at: number): Phase {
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

export interface Medians {
  rounds: number | null;
  interventions: number | null;
  answerHours: number | null;
}
/** Medians of what was collected, never of what was not. */
export function medians(cs: readonly Change[]): Medians {
  const collect = (f: (c: Change) => number | undefined) =>
    median(cs.flatMap((c) => f(c) ?? []));
  return {
    rounds: collect((c) => c.rounds),
    interventions: collect((c) => c.interventions),
    answerHours: collect((c) =>
      typeof c.reviewRequestedAt === "number" &&
      typeof c.firstAnswerAt === "number"
        ? (c.firstAnswerAt - c.reviewRequestedAt) / HOUR
        : undefined,
    ),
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

/** Windows of `windowDays` ending at the cut: the first `baselineWindows` are the baseline, the rest are judged. */
export function tile(
  ev: Evidence,
  p: Protocol,
): { baseline: Win[]; judged: Win[] } {
  const origin = Math.min(
    ...ev.observed.map((w) => w.from),
    ...ev.changes.map((c) => c.started),
    ev.cut - 1,
  );
  const width = p.windowDays * DAY;
  const n = Math.max(1, Math.ceil((ev.cut - origin) / width));
  const all = Array.from({ length: n }, (_, i): Win => {
    const from = ev.cut - (n - i) * width;
    const to = from + width;
    return { from, to, observed: covers(ev.observed, from, to) };
  });
  return {
    baseline: all.slice(0, p.baselineWindows),
    judged: all.slice(p.baselineWindows),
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
