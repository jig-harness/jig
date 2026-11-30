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
 * the default interval. The evidence starts at the oldest receipt that names
 * its tick `sweep`: an earlier release wrote `timer`, and its launch records
 * name no starter, so a host covers the window a week after it takes this
 * release, and the report supports nothing before that. Inputs that do not
 * read are left out and counted, and the report says the count is
 * incomplete. A steward pass acts on the dispatcher's own state, not on a
 * change outside, and is not counted.
 *
 * Two approximations hold until later steps. A pickup's change is its
 * item's last update, which a comment moves and an eligibility that arrives
 * elsewhere (a blocker closing, capacity freeing) does not. And a drive's
 * re-arm after a pass ended on the host is a change no wake or probe brings
 * before the local loop exists, so each such re-arm counts as one nothing
 * woke.
 */
import { basename, dirname } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { attempt, Defect, type Outcome } from "../../shared/outcome.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { receiptOrWhy, receiptPaths } from "../receipts.ts";
import { readOnlyStateDb } from "./state.ts";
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

/** The inputs the count could not read and leaves out. */
export interface Unread {
  receipts: number;
  records: number;
}

/** The count over the window. */
export interface SweepCount {
  since: string;
  until: string;
  days: number;
  /** The days of the window the evidence covers, from the oldest receipt that names its tick `sweep` (an earlier release's said `timer`, and its launch records name no starter), at most `days`. */
  coveredDays: number;
  /** Ticks in the window by what started them (`none` for a receipt that names nothing). */
  ticks: Record<string, number>;
  /** Launches the sweep started. */
  sweepLaunches: number;
  /** Of those, the ones nothing woke. */
  unwoken: LaunchStart[];
  threshold: number;
  /** The interval, in minutes, the count supports; `null` while the evidence covers less than the window. */
  supportedMin: number | null;
  unread: Unread;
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

/** Whether a receipt's own `startedBy` says `sweep`, as this release writes it, rather than an earlier release's `timer`. */
function writtenAsSweep(startedBy: string | undefined): boolean {
  return startedBy?.trim() === "sweep";
}

/** The whole days of `[sinceMs, untilMs)` the evidence covers: from the oldest sweep receipt this release wrote. */
function covered(
  ticks: readonly TickStart[],
  sinceMs: number,
  untilMs: number,
): number {
  const starts = ticks
    .filter((tick) => writtenAsSweep(tick.startedBy))
    .map((tick) => tick.startedMs);
  if (starts.length === 0) return 0;
  const from = Math.max(Math.min(...starts), sinceMs);
  return Math.max(0, Math.floor((untilMs - from) / DAY_MS));
}

/** The ticks in the window by what started them. */
function byCause(
  ticks: readonly TickStart[],
  inWindow: (ms: number) => boolean,
): Record<string, number> {
  const counts: Record<string, number> = Object.create(null) as Record<
    string,
    number
  >;
  for (const tick of ticks) {
    if (!inWindow(tick.startedMs)) continue;
    const causes = tickCauses(tick.startedBy);
    for (const cause of causes.length === 0 ? ["none"] : causes)
      counts[cause] = (counts[cause] ?? 0) + 1;
  }
  return counts;
}

/** The count over `[sinceMs, untilMs)` from the ticks and launches given, and the inputs that did not read. */
export function countSweeps(
  ticks: readonly TickStart[],
  launches: readonly LaunchStart[],
  window: { sinceMs: number; untilMs: number },
  threshold = UNWOKEN_THRESHOLD,
  unread: Unread = { receipts: 0, records: 0 },
): SweepCount {
  const { sinceMs, untilMs } = window;
  const days = Math.round((untilMs - sinceMs) / DAY_MS);
  const coveredDays = Math.min(days, covered(ticks, sinceMs, untilMs));
  const inWindow = (ms: number) => ms >= sinceMs && ms < untilMs;
  const sweeps = launches.filter(
    (launch) => inWindow(launch.createdMs) && counted(launch),
  );
  const unwoken = sweeps.filter((launch) => !brought(launch, ticks));
  return {
    since: isoFromMs(sinceMs),
    until: isoFromMs(untilMs),
    days,
    coveredDays,
    ticks: byCause(ticks, inWindow),
    sweepLaunches: sweeps.length,
    unwoken,
    threshold,
    supportedMin:
      unread.receipts + unread.records > 0
        ? null
        : supportedInterval(unwoken.length, coveredDays, days, threshold),
    unread,
  };
}

/** A receipt's tick as the count reads it: `held` for a tick that found its repositories held and read none, `unread` for a file that holds no receipt. */
function tickOf(path: string): TickStart | "held" | "unread" {
  const receipt = receiptOrWhy(path);
  if (typeof receipt === "string") return "unread";
  if (receipt.lockHeldBy !== undefined) return "held";
  const startedMs = parseMs(receipt.startedAt);
  if (!Number.isFinite(startedMs)) return "unread";
  if (receipt.startedBy !== undefined && typeof receipt.startedBy !== "string")
    return "unread";
  return {
    startedMs,
    startedBy: receipt.startedBy,
    repos: receipt.repos.map((repo) => repo.path),
  };
}

/** The receipts' ticks that started at or after `fromMs`, and how many receipts did not read. */
function readTickStarts(
  fromMs: number,
  root: string,
): { ticks: TickStart[]; unread: number } {
  const fromDay = isoFromMs(fromMs).slice(0, 10);
  const ticks: TickStart[] = [];
  let unread = 0;
  // The receipts are kept by day: an older day's are not read.
  for (const path of receiptPaths(root)) {
    if (basename(dirname(path)) < fromDay) continue;
    const tick = tickOf(path);
    if (tick === "unread") unread++;
    else if (tick !== "held" && tick.startedMs >= fromMs) ticks.push(tick);
  }
  return { ticks, unread };
}

/** The target a stored record acts on: its pull request, else its item. */
function targetOfStored(value: Record<string, unknown>): string {
  if (typeof value.pr === "number") return `#${value.pr}`;
  return typeof value.item === "string" ? value.item : "";
}

/** A time a stored record holds, in epoch milliseconds; `null` when it holds none that parses. */
function storedMs(value: unknown): number | null {
  const ms = typeof value === "string" ? parseMs(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

/** A stored launch record as the count reads it; `null` for one that does not read. */
function launchOf(text: string): LaunchStart | null {
  const parsed = attempt("unreadable", "the record is not JSON", () =>
    JSON.parse(text),
  );
  const value: unknown = parsed.ok ? parsed.value : null;
  if (!isMapping(value)) return null;
  const { id, action, repo, repoPath } = value;
  const createdMs = storedMs(value.createdAt);
  if (
    typeof id !== "string" ||
    typeof action !== "string" ||
    typeof repo !== "string" ||
    typeof repoPath !== "string" ||
    createdMs === null
  )
    return null;
  return {
    id,
    action,
    target: targetOfStored(value),
    repo,
    repoPath,
    createdMs,
    startedBy:
      typeof value.startedBy === "string" ? value.startedBy : undefined,
    changedMs: storedMs(value.changedAt),
  };
}

/** The launch records created at or after `fromMs`, as the count reads them, and how many did not read. */
function readLaunchStarts(
  fromMs: number,
  untilMs: number,
  root: string,
): { launches: LaunchStart[]; unread: number } {
  const opened = readOnlyStateDb(root);
  if (!opened.ok)
    throw new Defect(opened.failure.reason, {
      cause: opened.failure.cause,
    });
  if (opened.value === null) return { launches: [], unread: 0 };
  const { db } = opened.value;
  try {
    // Times are stored in one ISO form, so a text comparison selects by time.
    const rows = db
      .query(
        "SELECT record FROM launches WHERE record IS NOT NULL AND created_at >= ? AND created_at < ?",
      )
      .all(isoFromMs(fromMs), isoFromMs(untilMs)) as { record: string }[];
    const launches: LaunchStart[] = [];
    let unread = 0;
    for (const { record } of rows) {
      const launch = launchOf(record);
      if (launch === null) unread++;
      else launches.push(launch);
    }
    return { launches, unread };
  } finally {
    db.close();
  }
}

/** The count over the `days` before `untilMs`, from this host's receipts and launch records; or why they did not read. */
export function sweepCount(
  root: string,
  untilMs: number,
  days = SWEEP_COUNT_DAYS,
  threshold = UNWOKEN_THRESHOLD,
): Outcome<SweepCount, "unreadable"> {
  const sinceMs = untilMs - days * DAY_MS;
  return attempt(
    "unreadable",
    "the receipts or the launch records did not read",
    () => {
      // A day before the window, for the sweep before a launch at its start.
      const read = readTickStarts(sinceMs - DAY_MS, root);
      const stored = readLaunchStarts(sinceMs, untilMs, root);
      return countSweeps(
        read.ticks,
        stored.launches,
        { sinceMs, untilMs },
        threshold,
        { receipts: read.unread, records: stored.unread },
      );
    },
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
  const { receipts, records } = count.unread;
  if (receipts + records > 0)
    lines.push(
      `  incomplete: ${receipts} receipt(s) and ${records} launch record(s) did not read and are left out of the count`,
    );
  lines.push(
    count.supportedMin === null
      ? `  supports: nothing yet; the sweep receipts this release writes cover ${count.coveredDays} of the ${count.days} days`
      : count.supportedMin === LONGER_INTERVAL_MIN
        ? `  supports: a ${LONGER_INTERVAL_MIN}-minute sweep interval (at most ${count.threshold} launches nothing woke in ${count.days} days)`
        : `  supports: the default ${DEFAULT_INTERVAL_MIN}-minute sweep interval (more than ${count.threshold} launches nothing woke in ${count.days} days)`,
  );
  return lines;
}
