// Scope: when a disk or an account runs out, from readings over time. The pace
// comes from the losses between clean-ups only, over a recent and a longer
// span, and the two give the earliest and the latest time. Nothing here reads a
// clock, a disk or a store.

const HOUR_MS = 3_600_000;

export type RunOutKind = "disk" | "account";

export interface RunOutReading {
  readonly atMs: number;
  /** What was left then: bytes of a disk, or percentage points of an account
   * above its reserve. */
  readonly left: number;
  /** When the account's window begins anew. A disk has no such time. */
  readonly resetsAtMs?: number | null;
}

export interface RunOutForecast {
  /** At the faster of the two paces, or null when nothing is being lost. */
  readonly earliestMs: number | null;
  /** At the slower pace, or null when at that pace it never runs out. */
  readonly latestMs: number | null;
  /** How many readings the pace rests on, and since when. */
  readonly readings: number;
  readonly sinceMs: number;
}

export type RunOutOutlook =
  /** `old` and `too-few` give the last reading and no forecast. */
  | { readonly state: "old" | "too-few"; readonly last: RunOutReading }
  | {
      readonly state: "forecast";
      readonly last: RunOutReading;
      readonly forecast: RunOutForecast;
    };

const RULES = {
  // Runs fill and empty a disk by turns, so its pace needs days.
  disk: {
    recentMs: 24 * HOUR_MS,
    longMs: 72 * HOUR_MS,
    shortestMs: 6 * HOUR_MS,
  },
  // An account's pace can change within an hour.
  account: {
    recentMs: HOUR_MS,
    longMs: 3 * HOUR_MS,
    shortestMs: HOUR_MS,
  },
} as const satisfies Record<RunOutKind, object>;

/** A reading older than this says nothing of now. */
const OLD_MS = HOUR_MS;
const FEWEST_READINGS = 4;
/** A pace over less than this is chance. */
const SHORTEST_PACE_MS = HOUR_MS / 2;
/** A smaller rise of a disk's free space is ordinary coming and going. */
const CLEAN_UP_SHARE = 0.03;
/** Reset times of one window differ by this much between two readings. */
const SAME_RESET_MS = 10 * 60_000;
/** A larger fall of the used share, in points, is a new window. */
const SAME_USE_POINTS = 1;
/** A warning ends only when there is this much more time than starts one. */
const HOLD = 1.5;

/** Neighbouring readings, from one index to another, without a clean-up. */
interface Run {
  readonly from: number;
  readonly to: number;
}

interface CleanUp {
  /** The reading before it, and the highest one after it. */
  readonly from: number;
  readonly to: number;
  readonly freed: number;
}

const at = (readings: readonly RunOutReading[], index: number) =>
  readings[index] as RunOutReading;

/** Join a clean-up to the one before it when both are steps of the same one. */
function addCleanUp(
  cleanUps: CleanUp[],
  readings: readonly RunOutReading[],
  from: number,
  to: number,
) {
  const before = cleanUps.at(-1);
  const joins =
    before && at(readings, from).atMs - at(readings, before.to).atMs < HOUR_MS;
  if (joins) cleanUps.pop();
  const start = joins ? before.from : from;
  cleanUps.push({
    from: start,
    to,
    freed: at(readings, to).left - at(readings, start).left,
  });
}

/** Part a disk's readings into its clean-ups and the runs between them. */
function part(readings: readonly RunOutReading[], leastFreed: number) {
  const runs: Run[] = [];
  const cleanUps: CleanUp[] = [];
  let from = 0;
  let low = 0;
  let rising = false;
  for (let index = 1; index < readings.length; index += 1) {
    const { left } = at(readings, index);
    if (rising) {
      if (left >= at(readings, index - 1).left) continue;
      addCleanUp(cleanUps, readings, low, index - 1);
      from = index - 1;
      low = index;
      rising = false;
    } else if (left <= at(readings, low).left) low = index;
    else if (left - at(readings, low).left >= leastFreed) {
      runs.push({ from, to: low });
      rising = true;
    }
  }
  if (rising) addCleanUp(cleanUps, readings, low, readings.length - 1);
  else runs.push({ from, to: readings.length - 1 });
  return { runs, cleanUps };
}

/** What was lost per millisecond since `fromMs`, or nothing when the readings
 * cover too little time. */
function paceSince(
  readings: readonly RunOutReading[],
  runs: readonly Run[],
  fromMs: number,
): number | undefined {
  let lost = 0;
  let time = 0;
  for (const run of runs) {
    let from = run.from;
    while (from < run.to && at(readings, from).atMs < fromMs) from += 1;
    lost += at(readings, from).left - at(readings, run.to).left;
    time += at(readings, run.to).atMs - at(readings, from).atMs;
  }
  return time < SHORTEST_PACE_MS ? undefined : Math.max(0, lost / time);
}

/** What counts as left. A clean-up that recurs gives no space: what it freed
 * last is needed again before the next one, so the low point before it counts.
 * What a one-time clean-up freed counts in full. */
function countedLeft(
  readings: readonly RunOutReading[],
  cleanUps: readonly CleanUp[],
): number {
  const { left } = at(readings, readings.length - 1);
  const recurs = (one: CleanUp) =>
    cleanUps.some(
      (other) =>
        other !== one &&
        other.freed >= one.freed / 2 &&
        other.freed <= one.freed * 2,
    );
  const last = cleanUps.findLastIndex(recurs);
  const recurring = cleanUps[last];
  if (!recurring) return left;
  const freedLater = cleanUps
    .slice(last + 1)
    .reduce((sum, { freed }) => sum + freed, 0);
  return Math.min(left, at(readings, recurring.from).left + freedLater);
}

/** Where the readings of the account's present window begin. */
export function windowStart(readings: readonly RunOutReading[]): number {
  for (let index = readings.length - 1; index > 0; index -= 1) {
    const { left, resetsAtMs: reset } = at(readings, index);
    const { left: before, resetsAtMs: earlier } = at(readings, index - 1);
    if (left - before > SAME_USE_POINTS) return index;
    if (reset && earlier && Math.abs(reset - earlier) > SAME_RESET_MS)
      return index;
  }
  return 0;
}

/** The outlook from the readings of one disk or account window, the oldest
 * first. `full` is what it holds when nothing is used. */
export function runOutOutlook(
  kind: RunOutKind,
  all: readonly RunOutReading[],
  full: number,
  nowMs: number,
): RunOutOutlook | undefined {
  const readings = kind === "account" ? all.slice(windowStart(all)) : all;
  const last = readings.at(-1);
  if (!last) return undefined;
  const isOver = !!last.resetsAtMs && last.resetsAtMs <= nowMs;
  if (isOver || nowMs - last.atMs > OLD_MS) return { state: "old", last };
  const { recentMs, longMs, shortestMs } = RULES[kind];
  const used = readings.filter(({ atMs }) => atMs >= nowMs - longMs);
  const [first = last] = used;
  const basis = { readings: used.length, sinceMs: first.atMs };
  // Nothing is left, so no pace is needed to say when.
  if (last.left <= 0)
    return {
      state: "forecast",
      last,
      forecast: { earliestMs: last.atMs, latestMs: last.atMs, ...basis },
    };
  if (used.length < FEWEST_READINGS || last.atMs - first.atMs < shortestMs)
    return { state: "too-few", last };
  const { runs, cleanUps } =
    kind === "disk"
      ? part(readings, full * CLEAN_UP_SHARE)
      : { runs: [{ from: 0, to: readings.length - 1 }], cleanUps: [] };
  const long = paceSince(readings, runs, first.atMs);
  if (long === undefined) return { state: "too-few", last };
  const recent = paceSince(readings, runs, nowMs - recentMs) ?? long;
  const left = countedLeft(readings, cleanUps);
  const endsAt = (pace: number) =>
    pace > 0 ? Math.round(last.atMs + left / pace) : null;
  return {
    state: "forecast",
    last,
    forecast: {
      earliestMs: endsAt(Math.max(recent, long)),
      latestMs: endsAt(Math.min(recent, long)),
      ...basis,
    },
  };
}

/** Whether a forecast asks for a warning: it may run out within `leadMs`, and
 * before the account's window begins anew. One that is out already asks for
 * one that ends only with some time to spare, so a small shift neither ends a
 * warning nor gives a second one. */
export function warnsOfRunOut(
  { forecast, last }: Extract<RunOutOutlook, { state: "forecast" }>,
  leadMs: number,
  nowMs: number,
  isWarned: boolean,
): boolean {
  if (forecast.earliestMs === null) return false;
  const leftMs =
    Math.max(0, forecast.earliestMs - nowMs) / (isWarned ? HOLD : 1);
  return (
    leftMs <= leadMs && (!last.resetsAtMs || nowMs + leftMs < last.resetsAtMs)
  );
}
