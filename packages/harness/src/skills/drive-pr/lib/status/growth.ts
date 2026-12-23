/**
 * Change growth after review begins: how much the change at a round's head has
 * grown, by the size budget's own counting rule, against the head at which the
 * pull request became ready for review.
 *
 * Pure: it reads only the trees, events and commits it is given, so every
 * rule below is pinned in a test (`tools/drive-pr/__tests__/growth.test.ts`).
 *
 * Three rules are load-bearing here:
 *
 *   - The baseline is the head at which the pull request became READY for
 *     review. Where a reviewer also reviews drafts, its first reviewed head is
 *     early work in progress and is not that baseline (`readyBaselineHead`
 *     takes no first-reviewed head at all). A pull request opened Ready has no
 *     `ready_for_review` event, so its opening head is the baseline.
 *   - Test lines are reported apart from other lines, and the signal measures
 *     the other lines only: a repair that adds its test is the wanted
 *     behaviour, and a change that only adds tests is no growth to step back
 *     from.
 *   - A base merge and a conflict-repair round add no growth. The trees at the
 *     two heads are both the pull request's net diff against its base
 *     (`git diff --numstat <base>...<head>`), so a base merge leaves the
 *     net difference unchanged; and a conflict-repair round never raises the
 *     signal.
 *
 * The thresholds are configuration (`drive.growth_ticks` in
 * `growth-config.ts`), never restated here as prose: the declared number of
 * rounds after review began, the ratio and the floor in lines.
 */
import { uncountedReason } from "../../../../../../../plugin/shared/drive/change-size.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";

/** `drive.growth_rounds` when nothing sets it. */
export const DEFAULT_GROWTH_ROUNDS = 2;

/** `drive.growth_ratio` when nothing sets it. */
export const DEFAULT_GROWTH_RATIO = 0.5;

/** `drive.growth_floor_lines` when nothing sets it. */
export const DEFAULT_GROWTH_FLOOR_LINES = 100;

/** The most rounds the signal's declared count may ask for. */
export const MAX_GROWTH_ROUNDS = 12;

export interface GrowthSettings {
  /** Counting rounds after the ready mark before the signal may raise. */
  rounds: number;
  /** `grown other lines / current other lines` at or above which it may raise. */
  ratio: number;
  /** The least number of grown other lines it may raise on. */
  floorLines: number;
}

export const DEFAULT_GROWTH_SETTINGS: GrowthSettings = {
  rounds: DEFAULT_GROWTH_ROUNDS,
  ratio: DEFAULT_GROWTH_RATIO,
  floorLines: DEFAULT_GROWTH_FLOOR_LINES,
};

/** A repository path classified as test code, so its lines are reported apart. */
const TEST_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:__tests__|__snapshots__|test|tests|spec|specs|e2e|fixtures)\//i,
  /[._-](?:test|spec)s?\.[cm]?[jt]sx?$/i,
  /\.(?:test|spec|e2e|snap)\.[cm]?[jt]sx?$/i,
  /\.(?:test|spec)\.(?:rb|py|go|rs|java|kt|kts|swift|php|cs|c|cc|cpp|h)$/i,
  /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:go|rb|py|exs|rs))$/i,
  /(?:^|\/)Test[A-Z][^/]*\.(?:java|kt|cs|swift)$/,
];

/** Whether `path` is test code, reported apart from other lines. */
export function isTestPath(path: string): boolean {
  return TEST_PATTERNS.some((pattern) => pattern.test(path));
}

export interface FileLines {
  path: string;
  lines: number;
}

export interface TreeStats {
  other: FileLines[];
  test: FileLines[];
  /** Files the size budget does not count, with their lines and the reason. */
  uncounted: UncountedFile[];
}

export interface UncountedFile {
  path: string;
  lines: number;
  why: string;
}

/**
 * Split one `git diff --numstat` answer into the size budget's counts: lines
 * of other files, test files separately, and the files the budget leaves out.
 * Binary files (`-\t-`) are files with zero lines.
 */
export function measureTree(numstat: string): TreeStats {
  const other: FileLines[] = [];
  const test: FileLines[] = [];
  const uncounted: UncountedFile[] = [];
  for (const line of numstat.split("\n")) {
    const [added, deleted, path] = line.split("\t");
    if (added === undefined || deleted === undefined || path === undefined)
      continue;
    if (path === "") continue;
    const lines =
      (/^\d+$/.test(added) ? Number(added) : 0) +
      (/^\d+$/.test(deleted) ? Number(deleted) : 0);
    const why = uncountedReason(path);
    if (why !== undefined) uncounted.push({ path, lines, why });
    else if (isTestPath(path)) test.push({ path, lines });
    else other.push({ path, lines });
  }
  return { other, test, uncounted };
}

export interface LineGrowth {
  baselineLines: number;
  currentLines: number;
  grownLines: number;
  grownFiles: number;
}

export interface GrowthFigures {
  other: LineGrowth;
  test: LineGrowth;
  ratio: number;
  /** Whether the round was conflict repair, whose round adds no growth. */
  conflictRepair: boolean;
}

function fileMap(files: readonly FileLines[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const file of files) map.set(file.path, file.lines);
  return map;
}

/**
 * Growth between two trees: lines and files the head has that the baseline did
 * not, per file, never negative. A file absent from the baseline and present
 * at the head is a grown file even when its line count is zero (a binary
 * file), and a file whose changed lines fell is no growth.
 */
function growthOf(
  baseline: readonly FileLines[],
  current: readonly FileLines[],
): LineGrowth {
  const before = fileMap(baseline);
  const after = fileMap(current);
  let baselineLines = 0;
  let currentLines = 0;
  for (const lines of before.values()) baselineLines += lines;
  for (const lines of after.values()) currentLines += lines;
  let grownLines = 0;
  let grownFiles = 0;
  for (const [path, lines] of after) {
    const was = before.get(path);
    if (was === undefined) {
      grownFiles += 1;
      grownLines += lines;
    } else if (lines > was) {
      grownFiles += 1;
      grownLines += lines - was;
    }
  }
  return { baselineLines, currentLines, grownLines, grownFiles };
}

/**
 * The growth of `head` against `baseline`. `conflictRepair` marks a round
 * whose own work adds no growth: its figures are measured, and the signal
 * below never raises on it.
 */
export function growthBetween(
  baseline: TreeStats,
  head: TreeStats,
  options: { conflictRepair?: boolean } = {},
): GrowthFigures {
  const other = growthOf(baseline.other, head.other);
  const test = growthOf(baseline.test, head.test);
  return {
    other,
    test,
    ratio: other.currentLines === 0 ? 0 : other.grownLines / other.currentLines,
    conflictRepair: options.conflictRepair === true,
  };
}

export interface GrowthSignal {
  due: boolean;
  /** Whether the change is growing across new files with no repeated file. */
  grownLines: number;
  grownFiles: number;
  testLines: number;
  testFiles: number;
  ratio: number;
  rounds: number;
  roundsThreshold: number;
  ratioThreshold: number;
  floorLines: number;
}

/**
 * The advisory growth signal. It raises when the change has had at least the
 * declared number of counting rounds since review began, the grown OTHER
 * lines reach the declared floor, and their share of the change's current
 * other lines reaches the declared ratio. A change that only adds tests never
 * raises it; a conflict-repair round adds no growth and never raises it; a
 * base merge leaves the net difference unchanged and so never raises it.
 */
export function growthSignal(
  figures: GrowthFigures,
  roundsSinceReady: number,
  settings: GrowthSettings,
  options: { baseMerge?: boolean } = {},
): GrowthSignal {
  const due =
    !figures.conflictRepair &&
    options.baseMerge !== true &&
    roundsSinceReady >= settings.rounds &&
    figures.other.grownLines >= settings.floorLines &&
    figures.ratio >= settings.ratio &&
    figures.other.grownLines > 0;
  return {
    due,
    grownLines: figures.other.grownLines,
    grownFiles: figures.other.grownFiles,
    testLines: figures.test.grownLines,
    testFiles: figures.test.grownFiles,
    ratio: figures.ratio,
    rounds: roundsSinceReady,
    roundsThreshold: settings.rounds,
    ratioThreshold: settings.ratio,
    floorLines: settings.floorLines,
  };
}

export interface GrowthCommit {
  oid: string;
  committedDate: string;
}

export interface ReadyBaseline {
  head: string | null;
  source: "ready-event" | "opened" | "none";
  at: string | null;
}

/** A readable `ready_for_review` event: its time and optional commit. */
interface ReadyEvent {
  at: string;
  commit: string | null;
}

function readyEvents(events: readonly unknown[]): ReadyEvent[] | null {
  const found: ReadyEvent[] = [];
  for (const event of events) {
    if (typeof event !== "object" || event === null || Array.isArray(event))
      return null;
    const record = event as Record<string, unknown>;
    if (typeof record.event !== "string") return null;
    if (record.event !== "ready_for_review") continue;
    const at = record.created_at;
    if (typeof at !== "string" || !Number.isFinite(parseMs(at))) return null;
    const commit =
      typeof record.commit_id === "string"
        ? record.commit_id
        : typeof record.commitId === "string"
          ? record.commitId
          : null;
    found.push({ at, commit: commit === "" ? null : commit });
  }
  return found.sort((a, b) => parseMs(a.at) - parseMs(b.at));
}

function commitAt(
  commits: readonly GrowthCommit[],
  at: string | null,
): string | null {
  if (commits.length === 0) return null;
  if (at === null || !Number.isFinite(parseMs(at))) return null;
  const atMs = parseMs(at);
  let picked: { oid: string; ms: number } | null = null;
  for (const commit of commits) {
    const ms = parseMs(commit.committedDate);
    if (!Number.isFinite(ms) || ms > atMs) continue;
    if (picked === null || ms > picked.ms) picked = { oid: commit.oid, ms };
  }
  if (picked !== null) return picked.oid;
  // Every commit is later than the mark: the oldest commit is the only head
  // that existed before it, if any did.
  const dated = commits
    .map((c) => ({ oid: c.oid, ms: parseMs(c.committedDate) }))
    .filter((c) => Number.isFinite(c.ms))
    .sort((a, b) => a.ms - b.ms);
  return dated[0]?.oid ?? null;
}

/**
 * The head at which the pull request became ready for review, from its
 * timeline, opening time and commits. The EARLIEST `ready_for_review` event
 * is the mark: review begins when the pull request first becomes ready, and
 * a later re-ready after a draft does not undo it. An event's own commit id
 * is used when it is one of the commits; otherwise the last commit at or
 * before the event's time.
 *
 * With no `ready_for_review` event the pull request was opened Ready, so the
 * head at its creation time is the baseline. A pull request never marked
 * Ready and never given a readable creation time has no baseline, never a
 * guessed one. No first-reviewed head is an input to this rule at all: where
 * a reviewer also reviews drafts, its first reviewed head is early work in
 * progress, not this baseline.
 */
export function readyBaselineHead(input: {
  createdAt: string | null;
  events: readonly unknown[];
  commits: readonly GrowthCommit[];
}): ReadyBaseline {
  const events = readyEvents(input.events);
  if (events === null) {
    // An unreadable timeline cannot say the pull request never became ready.
    return { head: null, source: "none", at: null };
  }
  const first = events[0];
  if (first !== undefined) {
    const byCommit =
      first.commit !== null && input.commits.some((c) => c.oid === first.commit)
        ? first.commit
        : null;
    const head = byCommit ?? commitAt(input.commits, first.at);
    return { head, source: "ready-event", at: first.at };
  }
  const head = commitAt(input.commits, input.createdAt);
  return head === null
    ? { head: null, source: "none", at: null }
    : { head, source: "opened", at: input.createdAt };
}

/** The JSON payload `drive-status.ts --json` carries for a growth report. */
export function growthPayload(
  signal: GrowthSignal | null,
  figures: GrowthFigures | null,
  baseline: ReadyBaseline | null,
  head: string,
): Record<string, unknown> | null {
  if (signal === null || figures === null || baseline === null) return null;
  if (baseline.head === null) return null;
  return {
    baselineHead: baseline.head,
    baselineSource: baseline.source,
    head,
    roundsSinceReady: signal.rounds,
    other: {
      baselineLines: figures.other.baselineLines,
      currentLines: figures.other.currentLines,
      grownLines: signal.grownLines,
      grownFiles: signal.grownFiles,
    },
    test: {
      baselineLines: figures.test.baselineLines,
      currentLines: figures.test.currentLines,
      grownLines: signal.testLines,
      grownFiles: signal.testFiles,
    },
    ratio: signal.ratio,
    conflictRepair: figures.conflictRepair,
    thresholds: {
      rounds: signal.roundsThreshold,
      ratio: signal.ratioThreshold,
      floorLines: signal.floorLines,
    },
  };
}

/** The size-budget recheck's answer for one head. */
export interface SizeBudgetStatus {
  budget: number;
  changedLines: number;
  openingLines: number | null;
  over: boolean;
  /** Whether the head crossed the budget after the pull request opened. */
  crossedSinceOpen: boolean | null;
  /** What the pass owes: bring the change back under, or park for a person. */
  action: "none" | "return-under-or-park";
}

/**
 * Recheck `pull_requests.size_budget` at one head against the budget and the
 * size at which the pull request opened. A head that opens over the budget
 * was the opening agent's accepted oversize, not a crossing since opening;
 * a head under the budget has nothing to do. A head over a budget it opened
 * under is the crossing this recheck exists for, and the pass either returns
 * the change under the budget or parks the framed scope decision.
 */
export function sizeBudgetStatus(
  budget: number | null,
  openingLines: number | null,
  changedLines: number,
): SizeBudgetStatus | null {
  if (budget === null) return null;
  const over = changedLines > budget;
  const crossedSinceOpen =
    openingLines === null ? null : openingLines <= budget && over;
  return {
    budget,
    changedLines,
    openingLines,
    over,
    crossedSinceOpen,
    action: crossedSinceOpen === true ? "return-under-or-park" : "none",
  };
}
