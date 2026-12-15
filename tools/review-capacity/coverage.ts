/**
 * Which stretches of time the rows can speak for. A queue reconstructed
 * from the outcome log is only as good as the ticks that wrote it: where
 * the tick wrote nothing for longer than a tick's gap, or wrote under a
 * release that did not yet log needs, or reported that it could not read a
 * repository, the queue is unknown there, never empty.
 *
 * The tick's own rows are the heartbeat: every event row is timed at the
 * tick that observed it, except a park's, which carries its receipt's time.
 * Ended rows are timed when a run ended, whoever noticed, so they say
 * nothing about the tick running. A failure notice marks a repository's
 * reads failing until the next of the tick's own rows about that repository
 * that shows a read working (not another failure notice, a defect or the
 * heartbeat row written whatever the turn read), and the tick's or the
 * host's until the next need row, which only a written line produces.
 */
import type { Interval } from "./episodes.ts";
import {
  clipped,
  complement,
  holding,
  merged,
  subtracted,
  totalMs,
} from "./intervals.ts";
import { releaseAtLeast, type TimedRow } from "./rows.ts";

/** The release whose ticks first logged needs opening and closing, and first named their release on every row. */
export const NEED_ROWS_SINCE = "0.314.0";

export type GapReason =
  | "no rows"
  | "need rows not written"
  | "repository failing"
  | "ticks failing";

export interface Gap extends Interval {
  reason: GapReason;
  /** The repository a failure notice names; `null` for one about every repository. */
  repo: string | null;
}

export interface CoverageOptions {
  /** The longest stretch between two of the tick's rows that still counts as observed. */
  gapMs: number;
  /** Whether the study counts needs, which the log shows only from `NEED_ROWS_SINCE`. */
  needs: boolean;
}

export interface Coverage {
  /** Stretches the tick is seen running in, host-wide, oldest first, disjoint. */
  observed: Interval[];
  /** Stretches between two of the tick's rows that are not observed, with why. */
  hostGaps: Gap[];
  /** Stretches a failure notice marks reads failing. */
  failures: Gap[];
  /** The first row a tick wrote under a release that logs needs; `null` when none did. */
  needHistoryMs: number | null;
}

const FAILURE_EVENTS = new Set([
  "repository-failing",
  "ticks-failing",
  "host-failing",
]);

/** Whether the tick wrote `row` at the time it carries. */
function tickTimed(row: TimedRow): boolean {
  return row.kind === "event" && !row.event.startsWith("park-");
}

function isNeedRow(row: TimedRow): boolean {
  return (
    row.kind === "event" &&
    (row.event === "need-opened" || row.event === "need-closed")
  );
}

function pairGap(
  a: TimedRow,
  b: TimedRow,
  options: CoverageOptions,
): GapReason | null {
  if (b.ms - a.ms > options.gapMs) return "no rows";
  const logged = (row: TimedRow) =>
    releaseAtLeast(row.release, NEED_ROWS_SINCE);
  if (options.needs && !(logged(a) && logged(b)))
    return "need rows not written";
  return null;
}

/** Event rows a repository's failure notice does not end on: another failure, a defect, or the heartbeat row written whatever the turn read. */
const NOT_RECOVERED: ReadonlySet<string> = new Set([
  ...FAILURE_EVENTS,
  "notices_read",
  "defect",
]);

/** Whether `row` shows a repository's reads working again: the tick's own row about it that is no failure, defect or heartbeat. */
function showsRecovery(row: TimedRow, failure: TimedRow): boolean {
  return (
    tickTimed(row) &&
    row.kind === "event" &&
    row.repo === failure.repo &&
    !NOT_RECOVERED.has(row.event)
  );
}

/** When the failure `rows[at]` reports stops holding: the next row that shows reads working again. */
function failureEnd(rows: readonly TimedRow[], at: number): number {
  const failure = rows[at] as TimedRow;
  const repository =
    failure.kind === "event" && failure.event === "repository-failing";
  const shows = (row: TimedRow) =>
    repository ? showsRecovery(row, failure) : isNeedRow(row);
  for (let i = at + 1; i < rows.length; i++) {
    const row = rows[i] as TimedRow;
    if (row.ms > failure.ms && shows(row)) return row.ms;
  }
  return rows.at(-1)?.ms ?? failure.ms;
}

function failureGaps(rows: readonly TimedRow[]): Gap[] {
  const gaps: Gap[] = [];
  rows.forEach((row, at) => {
    if (row.kind !== "event" || !FAILURE_EVENTS.has(row.event)) return;
    const repository = row.event === "repository-failing";
    gaps.push({
      fromMs: row.ms,
      toMs: failureEnd(rows, at),
      reason: repository ? "repository failing" : "ticks failing",
      repo: repository ? row.repo : null,
    });
  });
  return gaps;
}

/** What the rows can speak for, host-wide. */
export function coverage(
  rows: readonly TimedRow[],
  options: CoverageOptions,
): Coverage {
  const ticks = rows.filter(tickTimed);
  const observed: Interval[] = [];
  const hostGaps: Gap[] = [];
  for (let i = 1; i < ticks.length; i++) {
    const a = ticks[i - 1] as TimedRow;
    const b = ticks[i] as TimedRow;
    const reason = pairGap(a, b, options);
    if (reason === null) observed.push({ fromMs: a.ms, toMs: b.ms });
    else hostGaps.push({ fromMs: a.ms, toMs: b.ms, reason, repo: null });
  }
  const first = ticks.find((row) =>
    releaseAtLeast(row.release, NEED_ROWS_SINCE),
  );
  return {
    observed: merged(observed),
    hostGaps,
    failures: failureGaps(rows),
    needHistoryMs: first?.ms ?? null,
  };
}

/** The failures that bear on a queue of `repos` (`null`: every repository). */
function failuresFor(cov: Coverage, repos: ReadonlySet<string> | null): Gap[] {
  return cov.failures.filter(
    (gap) => gap.repo === null || repos === null || repos.has(gap.repo),
  );
}

/** The stretches a queue of `repos` is observed in, within `window`. */
export function observedFor(
  cov: Coverage,
  window: Interval,
  repos: ReadonlySet<string> | null,
): Interval[] {
  return subtracted(clipped(cov.observed, window), failuresFor(cov, repos));
}

export interface WindowCoverage {
  observedMs: number;
  totalMs: number;
  /** Observed over total, 0..1. */
  share: number;
  status: "complete" | "partial" | "unknown";
  /** The stretches not observed, with why, oldest first. */
  gaps: Gap[];
}

function reasonAt(cov: Coverage, failures: readonly Gap[], ms: number): Gap {
  const covering = (gap: Gap) => gap.fromMs <= ms && ms < gap.toMs;
  return (
    failures.find(covering) ??
    cov.hostGaps.find(covering) ?? {
      fromMs: ms,
      toMs: ms,
      reason: "no rows",
      repo: null,
    }
  );
}

/** How much of `window` a queue of `repos` is observed in, and where it is not. */
export function windowCoverage(
  cov: Coverage,
  window: Interval,
  repos: ReadonlySet<string> | null,
): WindowCoverage {
  const observed = observedFor(cov, window, repos);
  const failures = failuresFor(cov, repos);
  const gaps = complement(observed, window).map((part) => {
    const why = reasonAt(cov, failures, part.fromMs);
    return { ...part, reason: why.reason, repo: why.repo };
  });
  const observedMs = totalMs(observed);
  const total = window.toMs - window.fromMs;
  const share = total > 0 ? observedMs / total : 0;
  const status =
    observedMs === 0 ? "unknown" : observedMs < total ? "partial" : "complete";
  return { observedMs, totalMs: total, share, status, gaps };
}

/** Whether `ms` falls in a sorted, disjoint list of observed stretches. */
export function isObserved(observed: readonly Interval[], ms: number): boolean {
  return holding(observed, ms) !== undefined;
}
