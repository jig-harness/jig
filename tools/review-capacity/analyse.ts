/**
 * The study end to end over rows already read: what the rows can speak for,
 * the waits they show, each queue's figures over the window, the same over
 * a baseline window of equal length when one is given, the candidate rule
 * replayed with a person's releases, and the rule's sensitivity to its
 * thresholds. Nothing here reads a file, the clock or the forge.
 */
import {
  type Coverage,
  coverage,
  type Gap,
  observedFor,
  windowCoverage,
} from "./coverage.ts";
import { type Decision, decisions } from "./decisions.ts";
import type { Episode, Interval } from "./episodes.ts";
import { type QueueMeasures, queueMeasures } from "./measures.ts";
import { boundNeedStarts, needEpisodes } from "./needs.ts";
import { readyEpisodes } from "./ready.ts";
import { type Replay, type ReplaySummary, replay, summary } from "./replay.ts";
import type { ForgeFact, TimedRow } from "./rows.ts";
import type { Rule } from "./rule.ts";
import { depthSteps, segments } from "./timeline.ts";
import { type Feedback, feedback, type WorkDone, workDone } from "./work.ts";

/** Which waits the queue counts: review needs and ready pull requests, or one of the two. */
export type Scope = "review" | "needs" | "ready";

export interface StudyOptions {
  window: Interval;
  /** The start of a baseline window as long as `window`; `null` for none. */
  baselineFromMs: number | null;
  /** The repositories studied; `null` for every one the rows name. */
  repos: readonly string[] | null;
  /** Judge every repository's pickups against one shared queue. */
  pool: boolean;
  scope: Scope;
  rule: Rule;
  /** The rules the sensitivity table compares. */
  sweep: readonly Rule[];
  gapMs: number;
  reopenMs: number;
  /** Below this share of either window observed, the comparison is withheld. */
  coverageFloor: number;
  /** An assumed longest wait for a merge no row showed ready; `null` assumes none. */
  unseenWaitMs: number | null;
  /** Stretches a person released the hold in. */
  releases: readonly Interval[];
}

export interface StudyInput {
  rows: readonly TimedRow[];
  facts: readonly ForgeFact[];
}

export interface Totals {
  window: Interval;
  measures: QueueMeasures;
  work: WorkDone;
  feedback: Feedback;
}

export interface QueueStudy extends Totals {
  repos: string[];
  replay: Replay;
}

export interface ComparisonRow {
  label: string;
  window: number | null;
  baseline: number | null;
}

export interface Comparison {
  baseline: Interval;
  /** Why no conclusion may be drawn from the figures; `null` when they are comparable. */
  withheld: string | null;
  rows: ComparisonRow[];
}

export interface Study {
  /** Whether waits open before the rows began can be missing from them. */
  startKnown: boolean;
  needHistoryMs: number | null;
  failures: Gap[];
  queues: QueueStudy[];
  total: Totals;
  comparison: Comparison | null;
  replay: ReplaySummary;
  sensitivity: ReplaySummary[];
}

interface Queue {
  name: string;
  repos: ReadonlySet<string>;
}

interface Prepared {
  cov: Coverage;
  episodes: Episode[];
  decisions: Decision[];
  series: Interval;
  historyKnown: boolean;
  startKnown: boolean;
}

const inScope = (scope: Scope) => (e: Episode) =>
  e.family === "review" &&
  (scope === "review" || (scope === "needs") === (e.source === "need"));

/** A repository as rows name it, `owner/name`; rows about the host name none. */
const isRepository = (repo: string) => repo.includes("/");

function queuesOf(
  rows: readonly TimedRow[],
  facts: readonly ForgeFact[],
  options: StudyOptions,
): Queue[] {
  const named = new Set(
    [...rows.map((r) => r.repo), ...facts.map((f) => f.repo)].filter(
      isRepository,
    ),
  );
  const repos = [...(options.repos ?? named)].sort((a, b) =>
    a.localeCompare(b),
  );
  if (options.pool)
    return [{ name: "all repositories", repos: new Set(repos) }];
  return repos.map((repo) => ({ name: repo, repos: new Set([repo]) }));
}

/** Whether the rows reach back before need rows began, so no need already open then can be missing. */
function needHistoryKnown(rows: readonly TimedRow[], cov: Coverage): boolean {
  const first = rows.find(
    (r) => r.kind === "event" && !r.event.startsWith("park-"),
  );
  return (
    first !== undefined &&
    cov.needHistoryMs !== null &&
    first.ms < cov.needHistoryMs
  );
}

/** Whether the grown history is whole for the study: need rows matter only when needs count. */
function historyKnown(
  rows: readonly TimedRow[],
  cov: Coverage,
  scope: Scope,
): boolean {
  return scope === "ready" || needHistoryKnown(rows, cov);
}

/**
 * Whether waits open before the rows began are bounded: the need history is whole, and the
 * study counts no ready pull request, since no row marks one already ready when the rows begin.
 */
function startKnown(
  rows: readonly TimedRow[],
  cov: Coverage,
  scope: Scope,
): boolean {
  return scope === "needs" && needHistoryKnown(rows, cov);
}

function prepare(input: StudyInput, options: StudyOptions): Prepared {
  const cov = coverage(input.rows, {
    gapMs: options.gapMs,
    needs: options.scope !== "ready",
  });
  const needs = boundNeedStarts(
    needEpisodes(input.rows, options.reopenMs),
    cov.observed,
  );
  const ready = readyEpisodes(input.rows, input.facts, options.unseenWaitMs);
  const baselineFrom = options.baselineFromMs ?? options.window.fromMs;
  const length = options.window.toMs - options.window.fromMs;
  return {
    cov,
    episodes: [...needs, ...ready],
    decisions: decisions(input.rows),
    series: {
      fromMs: Math.min(
        input.rows[0]?.ms ?? options.window.fromMs,
        options.window.fromMs,
        baselineFrom,
      ),
      // A baseline window need not end before the study window does: keep the series over both.
      toMs: Math.max(options.window.toMs, baselineFrom + length),
    },
    historyKnown: historyKnown(input.rows, cov, options.scope),
    startKnown: startKnown(input.rows, cov, options.scope),
  };
}

function totals(
  prepared: Prepared,
  rows: readonly TimedRow[],
  queue: Queue,
  window: Interval,
  options: StudyOptions,
): Totals {
  const mine = prepared.episodes.filter((e) => queue.repos.has(e.repo));
  const counted = mine.filter(inScope(options.scope));
  const ownRows = rows.filter((r) => queue.repos.has(r.repo));
  const steps = {
    observed: depthSteps(counted, "observed", prepared.series),
    upper: depthSteps(counted, "upper", prepared.series),
  };
  return {
    window,
    measures: queueMeasures({
      queue: queue.name,
      counted,
      operations: mine.filter((e) => e.family === "operations"),
      steps,
      coverage: windowCoverage(prepared.cov, window, queue.repos),
      window,
    }),
    work: workDone(
      mine.filter((e) => e.source === "ready"),
      ownRows,
      window,
    ),
    feedback: feedback(counted, ownRows, window),
  };
}

function replayQueue(
  prepared: Prepared,
  queue: Queue,
  rule: Rule,
  options: StudyOptions,
): Replay {
  const counted = prepared.episodes
    .filter((e) => queue.repos.has(e.repo))
    .filter(inScope(options.scope));
  const observed = observedFor(prepared.cov, prepared.series, queue.repos);
  const series = (bound: "observed" | "upper") =>
    segments(
      depthSteps(counted, bound, prepared.series),
      observed,
      prepared.series,
    );
  return replay({
    rule,
    observed: series("observed"),
    upper: series("upper"),
    upperBounds: prepared.startKnown,
    decisions: prepared.decisions.filter((d) => queue.repos.has(d.repo)),
    releases: options.releases,
    window: options.window,
  });
}

const HOUR_MS = 3_600_000;

function perMerged(value: number, t: Totals): number | null {
  return t.work.merged === 0 ? null : value / t.work.merged;
}

function causeRows(now: Totals, base: Totals): ComparisonRow[] {
  const causes = new Set(
    [...now.measures.byCause, ...base.measures.byCause].map((row) => row.cause),
  );
  const hours = (t: Totals, cause: string) =>
    perMerged(
      (t.measures.byCause.find((row) => row.cause === cause)?.waitMs ?? 0) /
        HOUR_MS,
      t,
    );
  return [...causes].map((cause) => ({
    label: `waiting on ${cause}, hours per merged pull request`,
    window: hours(now, cause),
    baseline: hours(base, cause),
  }));
}

function lostRows(now: Totals, base: Totals): ComparisonRow[] {
  const count = (t: Totals, cause: string) =>
    perMerged(
      t.measures.lost.find((row) => row.cause === cause)?.count ?? 0,
      t,
    );
  const redrive = (t: Totals) =>
    perMerged(
      t.measures.lost.reduce((sum, row) => sum + row.redriveMs, 0) / HOUR_MS,
      t,
    );
  return [
    ...["conflict", "head moved", "re-armed", "other"].map((cause) => ({
      label: `readiness lost to ${cause}, per merged pull request`,
      window: count(now, cause),
      baseline: count(base, cause),
    })),
    {
      label: "re-drive hours after lost readiness, per merged pull request",
      window: redrive(now),
      baseline: redrive(base),
    },
  ];
}

function withheld(
  now: Totals,
  base: Totals,
  floor: number,
  historyKnown: boolean,
): string | null {
  if (!historyKnown)
    return "the rows do not reach back before need rows began, so a need already open then and never closed may be missing";
  const low = [now, base].find((t) => t.measures.coverage.share < floor);
  if (low !== undefined)
    return `the rows cover ${(low.measures.coverage.share * 100).toFixed(1)}% of a window, below the floor of ${(floor * 100).toFixed(0)}%`;
  if (now.work.merged === 0 || base.work.merged === 0)
    return "a window merged no pull request, so there is no completed work to compare against";
  return null;
}

/** A window the rows never observed shows unknown figures, never zeros. */
function compare(
  now: Totals,
  base: Totals,
  floor: number,
  historyKnown: boolean,
): Comparison {
  const seen = (t: Totals, value: number | null) =>
    t.measures.coverage.share > 0 ? value : null;
  return {
    baseline: base.window,
    withheld: withheld(now, base, floor, historyKnown),
    rows: [
      {
        label: "share of the window observed",
        window: now.measures.coverage.share,
        baseline: base.measures.coverage.share,
      },
      ...figureRows(now, base).map((row) => ({
        ...row,
        window: seen(now, row.window),
        baseline: seen(base, row.baseline),
      })),
    ],
  };
}

function figureRows(now: Totals, base: Totals): ComparisonRow[] {
  return [
    {
      label: "merged pull requests",
      window: now.work.merged,
      baseline: base.work.merged,
    },
    {
      label: "review queue depth, time-weighted mean (observed)",
      window: now.measures.observed.mean,
      baseline: base.measures.observed.mean,
    },
    {
      label: "review queue depth, time-weighted mean (upper bound)",
      window: now.measures.upper.mean,
      baseline: base.measures.upper.mean,
    },
    {
      label: "review wait, hours per merged pull request",
      window: perMerged(now.measures.waitMs / HOUR_MS, now),
      baseline: perMerged(base.measures.waitMs / HOUR_MS, base),
    },
    ...causeRows(now, base),
    ...lostRows(now, base),
  ];
}

/** The whole study over `input`. */
export function analyse(input: StudyInput, options: StudyOptions): Study {
  const prepared = prepare(input, options);
  const queues = queuesOf(input.rows, input.facts, options);
  const all: Queue = {
    name: "all repositories",
    repos: new Set(queues.flatMap((q) => [...q.repos])),
  };
  const length = options.window.toMs - options.window.fromMs;
  const total = totals(prepared, input.rows, all, options.window, options);
  const base = options.baselineFromMs;
  const replays = (rule: Rule) =>
    queues.map((q) => replayQueue(prepared, q, rule, options));
  const main = replays(options.rule);
  return {
    startKnown: prepared.startKnown,
    needHistoryMs: prepared.cov.needHistoryMs,
    failures: prepared.cov.failures.filter(
      (gap) => gap.repo === null || all.repos.has(gap.repo),
    ),
    queues: queues.map((q, i) => ({
      ...totals(prepared, input.rows, q, options.window, options),
      repos: [...q.repos],
      replay: main[i] as Replay,
    })),
    total,
    comparison:
      base === null
        ? null
        : compare(
            total,
            totals(
              prepared,
              input.rows,
              all,
              { fromMs: base, toMs: base + length },
              options,
            ),
            options.coverageFloor,
            prepared.historyKnown,
          ),
    replay: summary(options.rule, main),
    sensitivity: options.sweep.map((rule) => summary(rule, replays(rule))),
  };
}
