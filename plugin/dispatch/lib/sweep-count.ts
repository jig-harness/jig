/**
 * What the sweep still finds that nothing woke: the evidence a person reads
 * before lengthening the timer's interval
 * (`design/dark-factory-dispatch.md` § Refresh cadences, "The timer
 * sweep"). The dispatcher never changes the interval itself.
 *
 * Each tick's receipt names what started it (`startedBy`,
 * `tick-starter.ts`), and so does each launch record, from the tick that
 * launched it. A launch a sweep started was **brought** when a tick started
 * by a wake, a probe or the local loop read its repository after the change
 * the launch acts on and before the sweep that launched it. The change's
 * time is the record's `changedAt` (a pickup's item's last update, a
 * follow-up's merge); a launch whose record names none (a drive's re-arm)
 * takes the repository's previous sweep instead, since a change older than
 * that sweep would have been started by it. A launch with neither, or that
 * no such tick read in time, is one **nothing woke**: the count.
 *
 * Over a week, a count at most `UNWOKEN_THRESHOLD` (one a day) supports the
 * longer interval, `LONGER_INTERVAL_MIN` minutes: a quarter-hour's delay on
 * that few launches would have mattered to nobody. A higher count supports
 * the default interval. With less than the week's receipts on the host, the
 * report says so and supports nothing yet. A steward pass acts on the
 * dispatcher's own state, not on a change outside, and is not counted.
 */
import { basename, dirname } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { readReceipt, receiptPaths } from "../receipts.ts";
import { existingStateDb } from "./state.ts";
import { broughtBy, isSweep, tickCauses } from "./tick-starter.ts";

/** The days the count covers. */
export const SWEEP_COUNT_DAYS = 7;
/** The most launches nothing woke over the week that still support the longer interval: one a day. */
export const UNWOKEN_THRESHOLD = 7;
/** The interval the count supports when it is at most the threshold, in minutes. */
export const LONGER_INTERVAL_MIN = 15;
/** The timer's default interval, in minutes, which a higher count supports. */
export const DEFAULT_INTERVAL_MIN = 5;

const DAY_MS = 86_400_000;

/** One tick as its receipt says: when it started, what started it and the repositories it read. */
export interface TickStart {
  startedMs: number;
  startedBy: string | undefined;
  repos: string[];
}

/** One launch as its record says. */
export interface LaunchStart {
  id: string;
  action: string;
  /** The pull request or item it acts on. */
  target: string;
  repo: string;
  repoPath: string;
  createdMs: number;
  startedBy: string | undefined;
  changedMs: number | null;
}

/** The count over the window. */
export interface SweepCount {
  since: string;
  until: string;
  days: number;
  /** The days the host's receipts cover, at most `days`. */
  coveredDays: number;
  /** Ticks in the window by what started them (`none` for a receipt that names nothing). */
  ticks: Record<string, number>;
  /** Launches the sweep started. */
  sweepLaunches: number;
  /** Of those, the ones nothing woke. */
  unwoken: LaunchStart[];
  threshold: number;
  /** The interval, in minutes, the count supports; `null` while the receipts cover less than the window. */
  supportedMin: number | null;
}

/** Whether a launch is one the count weighs: a sweep's, acting on a change outside. */
function counted(launch: LaunchStart): boolean {
  return isSweep(launch.startedBy) && launch.action !== "steward";
}

/** The latest sweep of `repo` that started at or before `at`, by its start; `null` when none did. */
function sweepBefore(
  ticks: readonly TickStart[],
  repo: string,
  at: number,
): number | null {
  let found: number | null = null;
  for (const tick of ticks)
    if (
      isSweep(tick.startedBy) &&
      tick.repos.includes(repo) &&
      tick.startedMs <= at &&
      (found === null || tick.startedMs > found)
    )
      found = tick.startedMs;
  return found;
}

/**
 * Whether a wake, a probe or the local loop brought `launch` before the
 * sweep that started it: a tick of theirs read its repository after its
 * change and before that sweep.
 */
function brought(launch: LaunchStart, ticks: readonly TickStart[]): boolean {
  const sweep = sweepBefore(ticks, launch.repoPath, launch.createdMs);
  const before = sweep ?? launch.createdMs;
  const after =
    launch.changedMs ??
    (sweep === null ? null : sweepBefore(ticks, launch.repoPath, sweep - 1));
  if (after === null) return false;
  return ticks.some(
    (tick) =>
      broughtBy(tick.startedBy) &&
      tick.repos.includes(launch.repoPath) &&
      tick.startedMs > after &&
      tick.startedMs < before,
  );
}

/** The interval a count supports over a covered window, in minutes; `null` while the window is not covered. */
export function supportedInterval(
  unwoken: number,
  coveredDays: number,
  days: number,
  threshold: number,
): number | null {
  if (coveredDays < days) return null;
  return unwoken <= threshold ? LONGER_INTERVAL_MIN : DEFAULT_INTERVAL_MIN;
}

/** The count over `[sinceMs, untilMs)` from the ticks and launches given; `oldestMs` is the start of the oldest receipt on the host. */
export function countSweeps(
  ticks: readonly TickStart[],
  launches: readonly LaunchStart[],
  window: { sinceMs: number; untilMs: number; oldestMs: number | null },
  threshold = UNWOKEN_THRESHOLD,
): SweepCount {
  const { sinceMs, untilMs, oldestMs } = window;
  const days = Math.round((untilMs - sinceMs) / DAY_MS);
  const coveredMs =
    oldestMs === null ? 0 : untilMs - Math.max(oldestMs, sinceMs);
  const coveredDays = Math.max(0, Math.floor(coveredMs / DAY_MS));
  const inWindow = (ms: number) => ms >= sinceMs && ms < untilMs;
  const byCause: Record<string, number> = {};
  for (const tick of ticks) {
    if (!inWindow(tick.startedMs)) continue;
    const causes = tickCauses(tick.startedBy);
    for (const cause of causes.length === 0 ? ["none"] : causes)
      byCause[cause] = (byCause[cause] ?? 0) + 1;
  }
  const sweeps = launches.filter(
    (launch) => inWindow(launch.createdMs) && counted(launch),
  );
  const unwoken = sweeps.filter((launch) => !brought(launch, ticks));
  return {
    since: isoFromMs(sinceMs),
    until: isoFromMs(untilMs),
    days,
    coveredDays: Math.min(days, coveredDays),
    ticks: byCause,
    sweepLaunches: sweeps.length,
    unwoken,
    threshold,
    supportedMin: supportedInterval(
      unwoken.length,
      Math.min(days, coveredDays),
      days,
      threshold,
    ),
  };
}

/** A receipt's tick as the count reads it; `null` for a file that holds none, or a tick that found its repositories held and read none. */
function tickOf(path: string): TickStart | null {
  const receipt = readReceipt(path);
  if (receipt === null || receipt.lockHeldBy !== undefined) return null;
  const startedMs = parseMs(receipt.startedAt);
  return Number.isFinite(startedMs)
    ? {
        startedMs,
        startedBy: receipt.startedBy,
        repos: receipt.repos.map((repo) => repo.path),
      }
    : null;
}

/** The start of the oldest receipt on the host, from its first file; `null` when it holds none. */
function oldestStart(paths: readonly string[]): number | null {
  const first = paths[0] === undefined ? null : readReceipt(paths[0]);
  const ms = first === null ? Number.NaN : parseMs(first.startedAt);
  return Number.isFinite(ms) ? ms : null;
}

/** The receipts' ticks that started at or after `fromMs`, and the start of the oldest receipt on the host. */
function readTickStarts(
  fromMs: number,
  root: string,
): { ticks: TickStart[]; oldestMs: number | null } {
  const fromDay = isoFromMs(fromMs).slice(0, 10);
  const paths = receiptPaths(root);
  // The receipts are kept by day: an older day's are not read.
  const ticks = paths
    .filter((path) => basename(dirname(path)) >= fromDay)
    .map(tickOf)
    .filter(
      (tick): tick is TickStart => tick !== null && tick.startedMs >= fromMs,
    );
  return { ticks, oldestMs: oldestStart(paths) };
}

/** A stored launch record as the count reads it; `null` for one that does not read. */
function launchOf(text: string): LaunchStart | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    swallow(
      error,
      "a stored launch record does not read; the count leaves it out",
    );
    return null;
  }
  if (
    !isMapping(value) ||
    typeof value.id !== "string" ||
    typeof value.action !== "string" ||
    typeof value.repo !== "string" ||
    typeof value.repoPath !== "string" ||
    typeof value.createdAt !== "string"
  )
    return null;
  const createdMs = parseMs(value.createdAt);
  if (!Number.isFinite(createdMs)) return null;
  const changedMs =
    typeof value.changedAt === "string" ? parseMs(value.changedAt) : Number.NaN;
  const target =
    typeof value.pr === "number"
      ? `#${value.pr}`
      : typeof value.item === "string"
        ? value.item
        : "";
  return {
    id: value.id,
    action: value.action,
    target,
    repo: value.repo,
    repoPath: value.repoPath,
    createdMs,
    startedBy:
      typeof value.startedBy === "string" ? value.startedBy : undefined,
    changedMs: Number.isFinite(changedMs) ? changedMs : null,
  };
}

/** The launch records created at or after `fromMs`, as the count reads them. */
function readLaunchStarts(fromMs: number, root: string): LaunchStart[] {
  const db = existingStateDb(root);
  if (db === null) return [];
  const rows = db
    .query("SELECT record FROM launches WHERE record IS NOT NULL")
    .all() as { record: string }[];
  return rows.flatMap(({ record }) => {
    const launch = launchOf(record);
    return launch === null || launch.createdMs < fromMs ? [] : [launch];
  });
}

/** The count over the `days` before `untilMs`, from this host's receipts and launch records. */
export function sweepCount(
  root: string,
  untilMs: number,
  days = SWEEP_COUNT_DAYS,
  threshold = UNWOKEN_THRESHOLD,
): SweepCount {
  const sinceMs = untilMs - days * DAY_MS;
  // A day before the window, for the sweep before a launch at its start.
  const { ticks, oldestMs } = readTickStarts(sinceMs - DAY_MS, root);
  const launches = readLaunchStarts(sinceMs, root);
  return countSweeps(
    ticks,
    launches,
    { sinceMs, untilMs, oldestMs },
    threshold,
  );
}

/** The count as lines for a person. */
export function sweepCountLines(count: SweepCount, shown = 20): string[] {
  const causes = Object.entries(count.ticks)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([cause, n]) => `${cause} ${n}`);
  const lines = [
    `sweep count over the ${count.days} days from ${count.since} to ${count.until}`,
    `  ticks by what started them: ${causes.length === 0 ? "none" : causes.join(", ")}`,
    `  the sweep started ${count.sweepLaunches} launch(es); nothing had woken ${count.unwoken.length} of them`,
  ];
  for (const launch of count.unwoken.slice(0, shown))
    lines.push(
      `    ${isoFromMs(launch.createdMs)} ${launch.action} ${launch.target} in ${launch.repo} (record ${launch.id})`,
    );
  if (count.unwoken.length > shown)
    lines.push(`    and ${count.unwoken.length - shown} more`);
  lines.push(
    count.supportedMin === null
      ? `  supports: nothing yet; the receipts cover ${count.coveredDays} of the ${count.days} days`
      : count.supportedMin === LONGER_INTERVAL_MIN
        ? `  supports: a ${LONGER_INTERVAL_MIN}-minute sweep interval (at most ${count.threshold} launches nothing woke in ${count.days} days)`
        : `  supports: the default ${DEFAULT_INTERVAL_MIN}-minute sweep interval (more than ${count.threshold} launches nothing woke in ${count.days} days)`,
  );
  return lines;
}
