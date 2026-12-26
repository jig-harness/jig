/**
 * Change growth after review begins: how much the change at a round's head has
 * grown, by the size budget's own counting rule, against the head at which the
 * pull request became ready for review.
 *
 * Pure: it reads only the trees, events and commits it is given, so every
 * rule below is pinned in a test (`tools/drive-pr/__tests__/growth.test.ts`).
 *
 * Load-bearing rules here:
 *
 *   - The baseline is the head at which the pull request became READY for
 *     review. Where a reviewer also reviews drafts, its first reviewed head is
 *     early work in progress and is not that baseline (`readyBaselineHead`
 *     takes no first-reviewed head at all). A pull request opened Ready has no
 *     `ready_for_review` event, so its opening head is the baseline when
 *     positive evidence confirms it opened Ready.
 *   - Test lines are reported apart from other lines, and the signal measures
 *     the other lines only: a repair that adds its test is the wanted
 *     behaviour, and a change that only adds tests is no growth to step back
 *     from.
 *   - A base merge and a conflict-repair round add no growth. The trees at the
 *     two heads are both the pull request's net diff against its base
 *     (`git diff --numstat -z <base>...<head>`), so a base merge leaves the
 *     net difference unchanged; and a conflict-repair round never raises the
 *     signal.
 *
 * The thresholds are configuration (`drive.growth_rounds`,
 * `drive.growth_ratio`, and `drive.growth_floor_lines` in `growth-config.ts`),
 * never restated here as prose: the declared number of rounds after review
 * began, the ratio and the floor in lines.
 */
import {
  measureFilesZ,
  type Uncounted,
  type UncountedRule,
} from "../../../../../../../plugin/shared/drive/change-size.ts";
import { isGitSha } from "../../../../../../../plugin/shared/drive/cli.ts";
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
function isTestPath(path: string): boolean {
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
  uncounted: Uncounted[];
}

/**
 * Split one `git diff --numstat -z` answer into the size budget's counts:
 * lines of other files, test files separately, and what the budget's `rules`
 * (the audit record alone by default) leave out. A pure rename and a binary
 * file (`-\t-`) are files with zero lines.
 */
export function measureTree(
  numstatZ: string,
  rules?: readonly UncountedRule[],
): TreeStats {
  const other: FileLines[] = [];
  const test: FileLines[] = [];
  const uncounted: Uncounted[] = [];
  for (const file of measureFilesZ(numstatZ, rules)) {
    if (file.uncounted !== undefined) uncounted.push(file.uncounted);
    if (file.uncounted !== undefined && file.kept === 0) continue;
    (isTestPath(file.path) ? test : other).push({
      path: file.path,
      lines: file.kept,
    });
  }
  return { other, test, uncounted };
}

/** The changed lines the size budget counts: other and test lines together. */
export function totalLines(tree: TreeStats): number {
  return [...tree.other, ...tree.test].reduce((sum, f) => sum + f.lines, 0);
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

/** A server-side head witness recorded by the forge at `atMs`. */
interface HeadWitness {
  oid: string;
  atMs: number;
}

interface ParsedTimeline {
  ready: ReadyEvent[];
  hasConvertToDraft: boolean;
  forcePushMs: number[];
  witnesses: HeadWitness[];
}

function shaFrom(record: Record<string, unknown>): string | null {
  const raw = record.commit_id ?? record.commitId;
  if (typeof raw === "string" && isGitSha(raw)) return raw;
  const after = record.after_commit;
  if (typeof after !== "object" || after === null || Array.isArray(after)) {
    return null;
  }
  const sha = (after as Record<string, unknown>).sha;
  return typeof sha === "string" && isGitSha(sha) ? sha : null;
}

function validTimeMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = parseMs(value);
  return Number.isFinite(ms) ? ms : null;
}

function recordForcePush(
  record: Record<string, unknown>,
  acc: ParsedTimeline,
): boolean {
  const ms = validTimeMs(record.created_at);
  if (ms === null) return false;
  acc.forcePushMs.push(ms);
  const oid = shaFrom(record);
  if (oid !== null) acc.witnesses.push({ oid, atMs: ms });
  return true;
}

function recordReviewWitness(
  record: Record<string, unknown>,
  acc: ParsedTimeline,
): void {
  const ms = validTimeMs(record.submitted_at ?? record.created_at);
  const oid = shaFrom(record);
  if (oid !== null && ms !== null) acc.witnesses.push({ oid, atMs: ms });
}

function addTimelineRecord(
  record: Record<string, unknown>,
  acc: ParsedTimeline,
): boolean {
  const kind = record.event;
  if (typeof kind !== "string") return false;
  switch (kind) {
    case "ready_for_review":
      if (validTimeMs(record.created_at) === null) return false;
      acc.ready.push({
        at: record.created_at as string,
        commit: shaFrom(record),
      });
      return true;
    case "convert_to_draft":
      acc.hasConvertToDraft = true;
      return true;
    case "head_ref_force_pushed":
      return recordForcePush(record, acc);
    case "reviewed":
      recordReviewWitness(record, acc);
      return true;
    default:
      return true;
  }
}

function parseTimeline(
  events: readonly unknown[] | null,
): ParsedTimeline | null {
  if (events === null) return null;
  const acc: ParsedTimeline = {
    ready: [],
    hasConvertToDraft: false,
    forcePushMs: [],
    witnesses: [],
  };
  for (const event of events) {
    if (typeof event !== "object" || event === null || Array.isArray(event)) {
      return null;
    }
    if (!addTimelineRecord(event as Record<string, unknown>, acc)) return null;
  }
  acc.ready.sort((a, b) => parseMs(a.at) - parseMs(b.at));
  return acc;
}

function commitPrefixAt(
  commits: readonly GrowthCommit[],
  atMs: number,
): GrowthCommit[] | null {
  const prefix: GrowthCommit[] = [];
  for (const commit of commits) {
    const ms = parseMs(commit.committedDate);
    if (!Number.isFinite(ms)) return null;
    if (ms > atMs) break;
    prefix.push(commit);
  }
  return prefix;
}

/**
 * Reconstruct the historical head at `at` from oldest-to-newest first-parent
 * `commits` ONLY when corroborated and unrewritten:
 *   - fails closed (`null`) when history is truncated or force-pushed after `at`;
 *   - fails closed (`null`) when no commit is at or before `at` (never picks a
 *     post-event survivor);
 *   - walks oldest-to-newest and stops at the first commit after `at` so a
 *     backdated descendant of a post-event commit is never selected;
 *   - when more than one commit has `committedDate <= at`, requires a
 *     server-side witness at or before `at` naming that commit, because a
 *     locally prepared commit can be dated before the mark and pushed after it.
 */
function corroboratedCommitAt(
  commits: readonly GrowthCommit[],
  at: string | null,
  opts: {
    commitsTruncated?: boolean | undefined;
    forcePushMs: readonly number[];
    witnesses: readonly HeadWitness[];
  },
): string | null {
  if (commits.length === 0 || opts.commitsTruncated === true) return null;
  const atMs = validTimeMs(at);
  if (atMs === null || opts.forcePushMs.some((ms) => ms > atMs)) return null;
  const prefix = commitPrefixAt(commits, atMs);
  if (prefix === null || prefix.length === 0) return null;
  const latest = prefix[prefix.length - 1] as GrowthCommit;
  if (prefix.length === 1) return latest.oid;
  const corroborated = opts.witnesses.some(
    (w) => w.oid === latest.oid && w.atMs <= atMs,
  );
  return corroborated ? latest.oid : null;
}

/**
 * The head at which the pull request became ready for review, from its
 * timeline, opening time, draft state, and oldest-to-newest first-parent
 * commits. The EARLIEST `ready_for_review` event is the mark: review begins
 * when the pull request first becomes ready, and a later re-ready after a
 * draft does not undo it. An event's own commit id (or a drive-captured
 * ready head) is used directly; otherwise a corroborated commit at or before
 * the event's time, or `null` when uncorroborated or rewritten.
 *
 * With no `ready_for_review` event, positive evidence that the pull request
 * opened Ready is required (`isDraft === false`, or a `convert_to_draft`
 * event in a readable timeline) before substituting the opening head. A
 * failed or malformed timeline (`events === null` or unreadable) always
 * returns no baseline, never a guessed one.
 */
export function readyBaselineHead(input: {
  createdAt: string | null;
  events: readonly unknown[] | null;
  commits: readonly GrowthCommit[];
  isDraft?: boolean | null;
  commitsTruncated?: boolean;
  capturedReadyHead?: string | null;
}): ReadyBaseline {
  const parsed = parseTimeline(input.events);
  if (parsed === null) {
    return { head: null, source: "none", at: null };
  }
  const first = parsed.ready[0];
  if (first !== undefined) {
    const direct =
      first.commit ??
      (input.capturedReadyHead && isGitSha(input.capturedReadyHead)
        ? input.capturedReadyHead
        : null);
    const head =
      direct ??
      corroboratedCommitAt(input.commits, first.at, {
        commitsTruncated: input.commitsTruncated,
        forcePushMs: parsed.forcePushMs,
        witnesses: parsed.witnesses,
      });
    return { head, source: "ready-event", at: first.at };
  }
  const openedReady = input.isDraft === false || parsed.hasConvertToDraft;
  if (!openedReady) {
    return { head: null, source: "none", at: null };
  }
  const head = corroboratedCommitAt(input.commits, input.createdAt, {
    commitsTruncated: input.commitsTruncated,
    forcePushMs: parsed.forcePushMs,
    witnesses: parsed.witnesses,
  });
  return head === null
    ? { head: null, source: "none", at: null }
    : { head, source: "opened", at: input.createdAt };
}

/**
 * The opening head of a pull request for the size-budget recheck, derived
 * independently of whether the pull request is a draft or ever became Ready.
 * Returns `null` when opening evidence is missing, truncated, force-pushed
 * after opening, or uncorroborated.
 */
export function openingBaselineHead(input: {
  createdAt: string | null;
  events: readonly unknown[] | null;
  commits: readonly GrowthCommit[];
  commitsTruncated?: boolean;
}): string | null {
  const parsed = parseTimeline(input.events);
  if (parsed === null) return null;
  return corroboratedCommitAt(input.commits, input.createdAt, {
    commitsTruncated: input.commitsTruncated,
    forcePushMs: parsed.forcePushMs,
    witnesses: parsed.witnesses,
  });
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

/** The option a person chose when answering a parked size-budget decision. */
export type SizeBudgetOption = "defer" | "narrow" | "continue" | "other";

/** What a person's answer to a parked size-budget decision authorizes. */
export interface SizeBudgetAck {
  option: SizeBudgetOption;
  round: number;
  head: string;
  changedLines: number;
  budget: number;
  at: string;
}

/** The size-budget recheck's answer for one head. */
export interface SizeBudgetStatus {
  budget: number;
  changedLines: number;
  openingLines: number | null;
  over: boolean;
  /** Whether the head crossed the budget after the pull request opened. */
  crossedSinceOpen: boolean | null;
  /** What the pass owes: bring the change back under, park, or inspect an unmeasured opening. */
  action: "none" | "return-under-or-park" | "unresolved";
  /** The human answer currently authorizing this over-budget head, if any. */
  authorized: SizeBudgetAck | null;
}

/** Whether `ack` authorizes the current over-budget head without re-parking immediately. */
function activeBudgetAck(
  ack: SizeBudgetAck | null | undefined,
  head: string,
  changedLines: number,
  budget: number,
): SizeBudgetAck | null {
  if (ack === null || ack === undefined) return null;
  if (ack.option === "defer") {
    return changedLines <= ack.changedLines && budget >= ack.budget
      ? ack
      : null;
  }
  return head !== "" && ack.head === head ? ack : null;
}

/**
 * Recheck `pull_requests.size_budget` at one head against the budget, the
 * size at which the pull request opened, and any recorded human answer to a
 * prior budget park.
 *
 *   - Under budget or opened over budget: `action: "none"`.
 *   - Over budget with missing opening evidence and no active human
 *     authorization: `action: "unresolved"` so an unverified over-budget head
 *     never shares the under-budget action.
 *   - Crossed since opening or over budget with missing opening evidence, with
 *     an active human authorization (`defer` while the change has not grown
 *     further and the budget has not tightened, or `continue`/`narrow`/`other`
 *     on the answered head): `action: "none"` with `authorized` set; fresh
 *     evidence (a new head for `continue`/`narrow`/`other`, or further growth
 *     beyond the answered size for `defer`) re-arms `return-under-or-park` or
 *     `unresolved`.
 */
export function sizeBudgetStatus(
  budget: number | null,
  openingLines: number | null,
  changedLines: number,
  context?: { head?: string; ack?: SizeBudgetAck | null },
): SizeBudgetStatus | null {
  if (budget === null) return null;
  const over = changedLines > budget;
  const crossedSinceOpen =
    openingLines === null ? null : openingLines <= budget && over;
  const needsAuth =
    crossedSinceOpen === true || (over && openingLines === null);
  const authorized = needsAuth
    ? activeBudgetAck(context?.ack, context?.head ?? "", changedLines, budget)
    : null;
  const action =
    authorized !== null
      ? "none"
      : over && openingLines === null
        ? "unresolved"
        : crossedSinceOpen === true
          ? "return-under-or-park"
          : "none";
  return {
    budget,
    changedLines,
    openingLines,
    over,
    crossedSinceOpen,
    action,
    authorized,
  };
}

/**
 * Whether `status` must withhold `CONVERGED`: a crossing awaiting action, an
 * unmeasured over-budget head without authorization, or a `narrow` or
 * free-form (`other`) answer whose head is still over budget. A `defer`
 * authorization (within its authorized size and budget) permits convergence,
 * as does `continue` on the answered head.
 */
export function sizeBudgetConvergenceBlock(
  status: SizeBudgetStatus,
): "round-ready" | "indeterminate" | null {
  if (status.action === "unresolved") return "indeterminate";
  if (status.action === "return-under-or-park") return "round-ready";
  if (
    status.over &&
    status.crossedSinceOpen !== false &&
    (status.authorized?.option === "narrow" ||
      status.authorized?.option === "other")
  ) {
    return "round-ready";
  }
  return null;
}
