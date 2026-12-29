/**
 * Pure, portable extraction of newer hub world facts (`world_targets` /
 * `world_facts`) for pull requests, GitHub issues, and Linear issues
 * ([issue #3343](https://github.com/jig-harness/jig/issues/3343)).
 *
 * No `bun:` or `node:` imports, no `Date`, no throws.
 */
import type {
  LinePriority,
  LineWorldReview,
  LineWorldState,
} from "../../dispatch/lib/dashboard-contract.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type { ReportedRepoLine } from "./feed-fold.ts";
import { asObject } from "./host-wire.ts";
import {
  type HeldFact,
  type HeldTarget,
  ROW_FACT,
} from "./world-operations.ts";

/** Live world targets held by the hub for one repository's overlay pass. */
export interface RepoWorldTargets {
  readonly pulls: ReadonlyMap<number, HeldTarget>;
  readonly githubIssues: ReadonlyMap<number, HeldTarget>;
  readonly linearIssues: ReadonlyMap<string, HeldTarget>;
}

const FAILING_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "action_required",
  "cancelled",
  "startup_failure",
]);

const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set([
  "success",
  "neutral",
  "skipped",
]);

const PENDING_CHECK_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "in_progress",
  "waiting",
  "pending",
  "requested",
]);

const CLOSED_LINEAR_TYPES: ReadonlySet<string> = new Set([
  "completed",
  "canceled",
]);

const LINEAR_KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
const GITHUB_ISSUE_KEY_RE = /^(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)$/;

/** Parses a Linear issue identifier (`ENG-42`) from an item key; `null` otherwise. */
export function parseLinearItemKey(
  item: string | null | undefined,
): string | null {
  if (typeof item !== "string") return null;
  const trimmed = item.trim();
  return LINEAR_KEY_RE.test(trimmed) ? trimmed.toUpperCase() : null;
}

/** Parses a GitHub issue number for `repository` from `#42` or `owner/name#42`. */
export function parseGitHubIssueKey(
  item: string | null | undefined,
  repository: string,
): number | null {
  if (typeof item !== "string") return null;
  const match = GITHUB_ISSUE_KEY_RE.exec(item.trim());
  if (match === null) return null;
  const ownerRepo = match[1];
  if (
    ownerRepo !== undefined &&
    ownerRepo.toLowerCase() !== repository.trim().toLowerCase()
  ) {
    return null;
  }
  const num = Number(match[2]);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.every((entry) => typeof entry === "string")) return null;
  return [...value];
}

function factFreshMs(fact: HeldFact | undefined): number {
  if (fact === undefined) return 0;
  return Math.max(fact.version, fact.confirmedAt ?? 0);
}

/** Observation anchor (epoch ms) of a host's reported repository line. */
export function lineAnchorMs(
  line: ReportedRepoLine,
  reportedAt: number,
): number {
  const readAt = parseMs(line.repo.readAt ?? "");
  if (Number.isFinite(readAt)) return readAt;
  const finished = parseMs(line.finishedAt);
  if (Number.isFinite(finished)) return finished;
  const started = parseMs(line.startedAt);
  if (Number.isFinite(started)) return started;
  return reportedAt;
}

function linearPriorityValue(value: unknown): LinePriority["value"] | null {
  switch (value) {
    case 0:
      return "unset";
    case 1:
      return "urgent";
    case 2:
      return "high";
    case 3:
      return "medium";
    case 4:
      return "low";
    default:
      return null;
  }
}

interface ParsedCheckEntry {
  readonly name: string;
  readonly app: string | null;
  readonly state: "failure" | "pending" | "success";
  readonly freshMs: number;
  readonly sortMs: number;
}

function checkRunState(
  status: string,
  conclusion: string,
): "failure" | "pending" | "success" {
  if (conclusion !== "" && FAILING_CONCLUSIONS.has(conclusion))
    return "failure";
  if (conclusion !== "" && PASSING_CONCLUSIONS.has(conclusion))
    return "success";
  if (PENDING_CHECK_STATUSES.has(status) || status !== "completed")
    return "pending";
  return "success";
}

function checkRunSortMs(
  obj: Record<string, unknown>,
  fallback: number,
): number {
  const completedMs = parseMs(stringOrNull(obj.completedAt) ?? "");
  if (Number.isFinite(completedMs)) return completedMs;
  const startedMs = parseMs(stringOrNull(obj.startedAt) ?? "");
  return Number.isFinite(startedMs) ? startedMs : fallback;
}

function classifyCheckRun(
  obj: Record<string, unknown>,
  fact: HeldFact,
): ParsedCheckEntry | null {
  const name = stringOrNull(obj.name);
  if (name === null || name === "") return null;
  const status = stringOrNull(obj.status)?.toLowerCase() ?? "";
  const conclusion = stringOrNull(obj.conclusion)?.toLowerCase() ?? "";
  return {
    name,
    app: stringOrNull(obj.app),
    state: checkRunState(status, conclusion),
    freshMs: fact.version,
    sortMs: checkRunSortMs(obj, fact.version),
  };
}

function classifyStatus(
  context: string,
  obj: Record<string, unknown>,
  fact: HeldFact,
): ParsedCheckEntry | null {
  if (context === "") return null;
  const raw = stringOrNull(obj.state)?.toLowerCase() ?? "";
  const state =
    raw === "failure" || raw === "error"
      ? "failure"
      : raw === "pending"
        ? "pending"
        : "success";
  return {
    name: context,
    app: null,
    state,
    freshMs: fact.version,
    sortMs: fact.version,
  };
}

export interface PullCheckSummary {
  readonly failing: string[];
  readonly passingNewer: Set<string>;
  readonly pending: string[];
  readonly hasNewer: boolean;
  readonly hasNewerFailing: boolean;
  readonly hasNewerPending: boolean;
  readonly maxFreshMs: number;
}

function parseCheckFact(
  key: string,
  fact: HeldFact,
  effectiveHead: string | null,
): ParsedCheckEntry | null {
  const obj = asObject(fact.value);
  if (obj === null) return null;
  const head = stringOrNull(obj.head);
  if (effectiveHead !== null && head !== null && head !== effectiveHead)
    return null;
  if (key.startsWith("check:")) return classifyCheckRun(obj, fact);
  if (key.startsWith("status:"))
    return classifyStatus(key.slice("status:".length), obj, fact);
  return null;
}

function isNewerCheckEntry(
  entry: ParsedCheckEntry,
  prev: ParsedCheckEntry | undefined,
): boolean {
  if (prev === undefined) return true;
  if (entry.sortMs !== prev.sortMs) return entry.sortMs > prev.sortMs;
  return entry.freshMs > prev.freshMs;
}

function collectLatestChecks(
  facts: Readonly<Record<string, HeldFact>>,
  effectiveHead: string | null,
): Map<string, ParsedCheckEntry> {
  const latest = new Map<string, ParsedCheckEntry>();
  for (const [key, fact] of Object.entries(facts)) {
    const entry = parseCheckFact(key, fact, effectiveHead);
    if (entry === null) continue;
    const dedupeKey = `${entry.app ?? ""}\0${entry.name}`;
    if (isNewerCheckEntry(entry, latest.get(dedupeKey)))
      latest.set(dedupeKey, entry);
  }
  return latest;
}

function summarizePullChecks(
  facts: Readonly<Record<string, HeldFact>>,
  effectiveHead: string | null,
  anchorMs: number,
): PullCheckSummary {
  const latest = collectLatestChecks(facts, effectiveHead);
  const failing: string[] = [];
  const pending: string[] = [];
  const passingNewer = new Set<string>();
  let hasNewer = false;
  let hasNewerFailing = false;
  let hasNewerPending = false;
  let maxFreshMs = 0;

  for (const entry of latest.values()) {
    const isNewer = entry.freshMs > anchorMs;
    if (isNewer) {
      hasNewer = true;
      maxFreshMs = Math.max(maxFreshMs, entry.freshMs);
    }
    if (entry.state === "failure") {
      failing.push(entry.name);
      hasNewerFailing = hasNewerFailing || isNewer;
    } else if (entry.state === "pending") {
      pending.push(entry.name);
      hasNewerPending = hasNewerPending || isNewer;
    } else if (isNewer) {
      passingNewer.add(entry.name);
    }
  }

  failing.sort((a, b) => a.localeCompare(b));
  pending.sort((a, b) => a.localeCompare(b));
  return {
    failing,
    passingNewer,
    pending,
    hasNewer,
    hasNewerFailing,
    hasNewerPending,
    maxFreshMs,
  };
}

export interface PullReviewSummary {
  readonly reviews: LineWorldReview[];
  readonly newerChangesRequested: string[];
  readonly newerApproved: Set<string>;
  readonly hasNewer: boolean;
  readonly maxFreshMs: number;
}

interface ParsedReviewEntry {
  readonly review: LineWorldReview;
  readonly freshMs: number;
  readonly version: number;
}

function parseReviewFact(
  key: string,
  fact: HeldFact,
): ParsedReviewEntry | null {
  if (!key.startsWith("review:")) return null;
  const obj = asObject(fact.value);
  if (obj === null) return null;
  const author = stringOrNull(obj.author);
  const state = stringOrNull(obj.state)?.toLowerCase() ?? null;
  if (author === null || author === "" || state === null || state === "")
    return null;
  return {
    review: { author, state, commit: stringOrNull(obj.commit) },
    freshMs: fact.version,
    version: fact.version,
  };
}

function collectLatestReviews(
  facts: Readonly<Record<string, HeldFact>>,
): Map<string, ParsedReviewEntry> {
  const byAuthor = new Map<string, ParsedReviewEntry>();
  for (const [key, fact] of Object.entries(facts)) {
    const entry = parseReviewFact(key, fact);
    if (entry === null) continue;
    const authorKey = entry.review.author.toLowerCase();
    const prev = byAuthor.get(authorKey);
    const newer =
      prev === undefined ||
      entry.version > prev.version ||
      (entry.version === prev.version && entry.freshMs > prev.freshMs);
    if (newer) byAuthor.set(authorKey, entry);
  }
  return byAuthor;
}

function approvalMatchesHead(
  review: LineWorldReview,
  effectiveHead: string | null,
): boolean {
  if (review.state !== "approved") return false;
  return (
    effectiveHead === null ||
    review.commit === null ||
    review.commit === effectiveHead
  );
}

function summarizePullReviews(
  facts: Readonly<Record<string, HeldFact>>,
  effectiveHead: string | null,
  anchorMs: number,
): PullReviewSummary {
  const byAuthor = collectLatestReviews(facts);
  const reviews: LineWorldReview[] = [];
  const newerChangesRequested: string[] = [];
  const newerApproved = new Set<string>();
  let hasNewer = false;
  let maxFreshMs = 0;

  for (const entry of byAuthor.values()) {
    reviews.push(entry.review);
    if (entry.freshMs <= anchorMs) continue;
    hasNewer = true;
    maxFreshMs = Math.max(maxFreshMs, entry.freshMs);
    if (entry.review.state === "changes_requested")
      newerChangesRequested.push(entry.review.author);
    else if (approvalMatchesHead(entry.review, effectiveHead))
      newerApproved.add(entry.review.author.toLowerCase());
  }

  reviews.sort((a, b) => a.author.localeCompare(b.author));
  newerChangesRequested.sort((a, b) => a.localeCompare(b));
  return {
    reviews,
    newerChangesRequested,
    newerApproved,
    hasNewer,
    maxFreshMs,
  };
}

export interface PullOverlay {
  readonly observedMs: number;
  readonly confirmedAt: string | null;
  readonly liveState: "open" | "closed" | "merged";
  readonly endedAfterAnchor: boolean;
  readonly closedAtMs: number;
  readonly newerTitle?: string;
  readonly url?: string;
  readonly newerHead?: string;
  readonly newerDraft?: boolean;
  readonly newerMergeable?: boolean | null;
  readonly newerMergeStateStatus?: string | null;
  readonly newerHeld?: boolean;
  readonly newerCiHeld?: boolean;
  readonly hasNewerUnresolvedThread: boolean;
  readonly checks: PullCheckSummary;
  readonly reviews: PullReviewSummary;
  readonly world: LineWorldState;
}

function hasNewerUnresolvedThread(
  facts: Readonly<Record<string, HeldFact>>,
  anchorMs: number,
): { found: boolean; maxFreshMs: number } {
  let found = false;
  let maxFreshMs = 0;
  for (const [key, fact] of Object.entries(facts)) {
    if (!key.startsWith("thread:")) continue;
    const freshMs = fact.version;
    if (freshMs <= anchorMs) continue;
    if (asObject(fact.value)?.resolved === false) {
      found = true;
      maxFreshMs = Math.max(maxFreshMs, freshMs);
    }
  }
  return { found, maxFreshMs };
}

function booleanOrNull(value: unknown): boolean | null | undefined {
  return typeof value === "boolean" || value === null ? value : undefined;
}

function lowerStringOrNull(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" ? value.toLowerCase() : undefined;
}

function pullMergeability(
  facts: Readonly<Record<string, HeldFact>>,
  effectiveHead: string | null,
  anchorMs: number,
) {
  const mergeableHead = stringOrNull(facts.mergeableHead?.value);
  const matches =
    mergeableHead === null ||
    effectiveHead === null ||
    mergeableHead === effectiveHead;
  if (!matches) {
    return {
      freshMs: 0,
      mergeable: undefined,
      mergeStateStatus: undefined,
      newerMergeable: undefined,
      newerMergeStateStatus: undefined,
    };
  }
  const freshMs = Math.max(
    factFreshMs(facts.mergeable),
    factFreshMs(facts.mergeStateStatus),
  );
  const mergeable = booleanOrNull(facts.mergeable?.value);
  const mergeStateStatus = lowerStringOrNull(facts.mergeStateStatus?.value);
  const isNewer = freshMs > anchorMs;
  return {
    freshMs,
    mergeable,
    mergeStateStatus,
    newerMergeable: isNewer ? mergeable : undefined,
    newerMergeStateStatus: isNewer ? mergeStateStatus : undefined,
  };
}

function pullLiveState(
  target: HeldTarget,
  anchorMs: number,
  stateFreshMs: number,
): {
  readonly liveState: "open" | "closed" | "merged";
  readonly endedAfterAnchor: boolean;
  readonly closedAtMs: number;
} {
  const { state, merged, mergedAt } = target.facts;
  let liveState: "open" | "closed" | "merged" = "open";
  let closedAtMs = stateFreshMs;
  if (merged?.value === true || typeof mergedAt?.value === "string") {
    const parsedMergedAt = parseMs(stringOrNull(mergedAt?.value) ?? "");
    liveState = "merged";
    closedAtMs = Number.isFinite(parsedMergedAt)
      ? parsedMergedAt
      : stateFreshMs;
  } else if (state?.value === "closed" || !target.open) {
    liveState = "closed";
  }
  return {
    liveState,
    endedAfterAnchor: stateFreshMs > anchorMs && liveState !== "open",
    closedAtMs,
  };
}

function hasLabel(labels: readonly string[], name: string): boolean {
  return labels.some((label) => label.toLowerCase() === name);
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function buildPullWorldState(input: {
  readonly maxFreshMs: number;
  readonly confirmedAt: string | null;
  readonly liveState: "open" | "closed" | "merged";
  readonly effectiveHead: string | null;
  readonly draftValue: unknown;
  readonly mergeability: ReturnType<typeof pullMergeability>;
  readonly allLabels: string[] | null;
  readonly checks: PullCheckSummary;
  readonly reviews: PullReviewSummary;
  readonly newerAssignees: string[] | null;
}): LineWorldState {
  const world: LineWorldState = {
    observedAt: isoFromMs(input.maxFreshMs),
    confirmedAt: input.confirmedAt,
    state: input.liveState,
  };
  const extra: Partial<Mutable<LineWorldState>> = {};
  if (input.effectiveHead !== null) extra.head = input.effectiveHead;
  if (typeof input.draftValue === "boolean") extra.draft = input.draftValue;
  if (input.mergeability.mergeable !== undefined)
    extra.mergeable = input.mergeability.mergeable;
  if (input.mergeability.mergeStateStatus !== undefined)
    extra.mergeStateStatus = input.mergeability.mergeStateStatus;
  if (input.allLabels !== null) {
    extra.labels = input.allLabels;
    extra.held = hasLabel(input.allLabels, "jig:hold");
  }
  if (input.checks.failing.length > 0 || input.checks.hasNewer)
    extra.failingChecks = input.checks.failing;
  if (input.checks.pending.length > 0)
    extra.pendingChecks = input.checks.pending;
  if (input.reviews.reviews.length > 0) extra.reviews = input.reviews.reviews;
  if (input.newerAssignees !== null) extra.assignees = input.newerAssignees;
  return { ...world, ...extra };
}

function assemblePullOverlay(input: {
  readonly maxFreshMs: number;
  readonly confirmedAt: string | null;
  readonly liveState: "open" | "closed" | "merged";
  readonly endedAfterAnchor: boolean;
  readonly closedAtMs: number;
  readonly facts: Readonly<Record<string, HeldFact>>;
  readonly anchorMs: number;
  readonly titleFreshMs: number;
  readonly draftFreshMs: number;
  readonly newerHead: string | undefined;
  readonly mergeability: ReturnType<typeof pullMergeability>;
  readonly newerLabels: string[] | null;
  readonly hasNewerUnresolvedThread: boolean;
  readonly checks: PullCheckSummary;
  readonly reviews: PullReviewSummary;
  readonly world: LineWorldState;
}): PullOverlay {
  const { facts, anchorMs } = input;
  const extra: Partial<Mutable<PullOverlay>> = {};
  const title = stringOrNull(facts.title?.value);
  if (input.titleFreshMs > anchorMs && title !== null) extra.newerTitle = title;
  const url = stringOrNull(facts.url?.value);
  if (url !== null) extra.url = url;
  if (input.newerHead !== undefined) extra.newerHead = input.newerHead;
  if (input.draftFreshMs > anchorMs && typeof facts.draft?.value === "boolean")
    extra.newerDraft = facts.draft.value;
  if (input.mergeability.newerMergeable !== undefined)
    extra.newerMergeable = input.mergeability.newerMergeable;
  if (input.mergeability.newerMergeStateStatus !== undefined)
    extra.newerMergeStateStatus = input.mergeability.newerMergeStateStatus;
  if (input.newerLabels !== null) {
    extra.newerHeld = hasLabel(input.newerLabels, "jig:hold");
    extra.newerCiHeld = hasLabel(input.newerLabels, "ci:hold");
  }
  return {
    observedMs: input.maxFreshMs,
    confirmedAt: input.confirmedAt,
    liveState: input.liveState,
    endedAfterAnchor: input.endedAfterAnchor,
    closedAtMs: input.closedAtMs,
    ...extra,
    hasNewerUnresolvedThread: input.hasNewerUnresolvedThread,
    checks: input.checks,
    reviews: input.reviews,
    world: input.world,
  };
}

/** Extracts a newer pull-request overlay from `target`, or `null` when nothing is newer than `anchorMs`. */
export function extractPullOverlay(
  target: HeldTarget,
  anchorMs: number,
  reportedHead: string | null,
): PullOverlay | null {
  const { facts } = target;
  const stateFreshMs = Math.max(
    factFreshMs(facts.state),
    factFreshMs(facts.merged),
    factFreshMs(facts.mergedAt),
    target.open ? 0 : (target.confirmedAt ?? 0),
  );
  const headFreshMs = factFreshMs(facts.head);
  const titleFreshMs = factFreshMs(facts.title);
  const draftFreshMs = factFreshMs(facts.draft);
  const labelsFreshMs = factFreshMs(facts.labels);
  const assigneesFreshMs = factFreshMs(facts.assignees);

  const rawHead = stringOrNull(facts.head?.value);
  const newerHead =
    headFreshMs > anchorMs && rawHead !== null ? rawHead : undefined;
  const effectiveHead = newerHead ?? rawHead ?? reportedHead;

  const mergeability = pullMergeability(facts, effectiveHead, anchorMs);
  const checks = summarizePullChecks(facts, effectiveHead, anchorMs);
  const reviews = summarizePullReviews(facts, effectiveHead, anchorMs);
  const threads = hasNewerUnresolvedThread(facts, anchorMs);

  const maxFreshMs = Math.max(
    stateFreshMs,
    headFreshMs,
    titleFreshMs,
    draftFreshMs,
    mergeability.freshMs,
    labelsFreshMs,
    assigneesFreshMs,
    checks.maxFreshMs,
    reviews.maxFreshMs,
    threads.maxFreshMs,
  );
  if (maxFreshMs <= anchorMs) return null;

  const { liveState, endedAfterAnchor, closedAtMs } = pullLiveState(
    target,
    anchorMs,
    stateFreshMs,
  );
  const allLabels = stringList(facts.labels?.value);
  const newerLabels = labelsFreshMs > anchorMs ? allLabels : null;
  const confirmedAt =
    target.confirmedAt === null ? null : isoFromMs(target.confirmedAt);
  const newerAssignees =
    assigneesFreshMs > anchorMs ? stringList(facts.assignees?.value) : null;
  const world = buildPullWorldState({
    maxFreshMs,
    confirmedAt,
    liveState,
    effectiveHead,
    draftValue: facts.draft?.value,
    mergeability,
    allLabels,
    checks,
    reviews,
    newerAssignees,
  });

  return assemblePullOverlay({
    maxFreshMs,
    confirmedAt,
    liveState,
    endedAfterAnchor,
    closedAtMs,
    facts,
    anchorMs,
    titleFreshMs,
    draftFreshMs,
    newerHead,
    mergeability,
    newerLabels,
    hasNewerUnresolvedThread: threads.found,
    checks,
    reviews,
    world,
  });
}

export interface IssueOverlay {
  readonly observedMs: number;
  readonly closed: boolean;
  readonly newerTitle?: string;
  readonly priority?: LinePriority;
  readonly world: LineWorldState;
}

function preferCurrent<T>(
  rowIsCurrent: boolean,
  rowValue: T | null,
  issueValue: T | null,
): T | null {
  return rowIsCurrent ? (rowValue ?? issueValue) : (issueValue ?? rowValue);
}

function linearRowAssignees(
  rowObj: Record<string, unknown>,
): string[] | undefined {
  if (rowObj.assignee === null) return [];
  const assignee = asObject(rowObj.assignee);
  if (assignee === null) return undefined;
  const label =
    stringOrNull(assignee.displayName) ??
    stringOrNull(assignee.name) ??
    stringOrNull(assignee.id);
  return label === null ? undefined : [label];
}

function linearIssueAssignees(
  issueObj: Record<string, unknown>,
): string[] | undefined {
  if ("assigneeName" in issueObj) {
    const name = stringOrNull(issueObj.assigneeName);
    return name === null ? [] : [name];
  }
  if ("assigneeId" in issueObj) {
    const id = stringOrNull(issueObj.assigneeId);
    return id === null ? [] : [id];
  }
  return undefined;
}

function linearAssignees(
  issueObj: Record<string, unknown> | null,
  rowObj: Record<string, unknown> | null,
  rowIsCurrent: boolean,
): string[] | undefined {
  if (rowIsCurrent && rowObj !== null) return linearRowAssignees(rowObj);
  return issueObj === null ? undefined : linearIssueAssignees(issueObj);
}

function isLinearClosed(
  target: HeldTarget,
  issueObj: Record<string, unknown> | null,
  rowFact: HeldFact | undefined,
  rowIsCurrent: boolean,
  stateType: string | null,
): boolean {
  if (target.departed || issueObj?.archivedAt != null) return true;
  if (stateType !== null && CLOSED_LINEAR_TYPES.has(stateType.toLowerCase()))
    return true;
  return rowIsCurrent && rowFact?.value === null;
}

function buildLinearOverlayResult(input: {
  readonly observedMs: number;
  readonly confirmedAt: string | null;
  readonly closed: boolean;
  readonly stateName: string | null;
  readonly stateType: string | null;
  readonly assignees: string[] | undefined;
  readonly title: string | null;
  readonly priorityValue: LinePriority["value"] | null;
}): IssueOverlay {
  const world: LineWorldState = {
    observedAt: isoFromMs(input.observedMs),
    confirmedAt: input.confirmedAt,
    state: input.stateName ?? (input.closed ? "closed" : "open"),
    ...(input.stateType === null ? {} : { stateType: input.stateType }),
    ...(input.assignees === undefined ? {} : { assignees: input.assignees }),
  };
  return {
    observedMs: input.observedMs,
    closed: input.closed,
    ...(input.title === null ? {} : { newerTitle: input.title }),
    ...(input.priorityValue === null
      ? {}
      : {
          priority: {
            value: input.priorityValue,
            readAt: isoFromMs(input.observedMs),
          },
        }),
    world,
  };
}

function readLinearOverlayFields(
  issueObj: Record<string, unknown> | null,
  rowObj: Record<string, unknown> | null,
  rowIsCurrent: boolean,
) {
  const rowState = asObject(rowObj?.state);
  const stateType = preferCurrent(
    rowIsCurrent,
    stringOrNull(rowState?.type),
    stringOrNull(issueObj?.stateType),
  );
  const stateName =
    preferCurrent(
      rowIsCurrent,
      stringOrNull(rowState?.name),
      stringOrNull(issueObj?.stateName),
    ) ?? stringOrNull(issueObj?.stateId);
  const title = preferCurrent(
    rowIsCurrent,
    stringOrNull(rowObj?.title),
    stringOrNull(issueObj?.title),
  );
  const priorityValue = linearPriorityValue(
    preferCurrent(
      rowIsCurrent,
      rowObj?.priority ?? null,
      issueObj?.priority ?? null,
    ),
  );
  return { stateType, stateName, title, priorityValue };
}

function extractLinearOverlay(
  target: HeldTarget,
  anchorMs: number,
): IssueOverlay | null {
  const issueFact = target.facts.issue;
  const rowFact = target.facts[ROW_FACT];
  const issueMs = factFreshMs(issueFact);
  const rowMs = factFreshMs(rowFact);
  const observedMs = Math.max(issueMs, rowMs, target.confirmedAt ?? 0);
  if (observedMs <= anchorMs) return null;

  const issueObj = asObject(issueFact?.value);
  const rowObj = asObject(rowFact?.value);
  const rowIsCurrent = rowFact !== undefined && rowMs >= issueMs;
  const fields = readLinearOverlayFields(issueObj, rowObj, rowIsCurrent);
  const closed = isLinearClosed(
    target,
    issueObj,
    rowFact,
    rowIsCurrent,
    fields.stateType,
  );
  return buildLinearOverlayResult({
    observedMs,
    confirmedAt:
      target.confirmedAt === null ? null : isoFromMs(target.confirmedAt),
    closed,
    stateName: fields.stateName,
    stateType: fields.stateType,
    assignees: linearAssignees(issueObj, rowObj, rowIsCurrent),
    title: fields.title,
    priorityValue: fields.priorityValue,
  });
}

function buildGitHubIssueWorld(input: {
  readonly observedMs: number;
  readonly confirmedAt: string | null;
  readonly state: string;
  readonly labels: string[] | null;
  readonly assignees: string[] | null;
}): LineWorldState {
  const extra: Partial<Mutable<LineWorldState>> = {};
  if (input.labels !== null) extra.labels = input.labels;
  if (input.assignees !== null) extra.assignees = input.assignees;
  return {
    observedAt: isoFromMs(input.observedMs),
    confirmedAt: input.confirmedAt,
    state: input.state,
    ...extra,
  };
}

function extractGitHubIssueOverlay(
  target: HeldTarget,
  anchorMs: number,
): IssueOverlay | null {
  const { state, title, labels, assignees } = target.facts;
  const stateMs = Math.max(
    factFreshMs(state),
    target.open ? 0 : (target.confirmedAt ?? 0),
  );
  const titleMs = factFreshMs(title);
  const observedMs = Math.max(
    stateMs,
    titleMs,
    factFreshMs(labels),
    factFreshMs(assignees),
  );
  if (observedMs <= anchorMs) return null;

  const closed =
    stateMs > anchorMs && (state?.value === "closed" || !target.open);
  const world = buildGitHubIssueWorld({
    observedMs,
    confirmedAt:
      target.confirmedAt === null ? null : isoFromMs(target.confirmedAt),
    state: closed ? "closed" : (stringOrNull(state?.value) ?? "open"),
    labels: stringList(labels?.value),
    assignees: stringList(assignees?.value),
  });
  const newerTitle = titleMs > anchorMs ? stringOrNull(title?.value) : null;
  return {
    observedMs,
    closed,
    ...(newerTitle === null ? {} : { newerTitle }),
    world,
  };
}

/** Extracts an issue overlay for a Linear or GitHub item key, or `null` if none is newer. */
export function itemOverlayFor(
  item: string | null | undefined,
  repository: string,
  world: RepoWorldTargets,
  anchorMs: number,
): IssueOverlay | null {
  const linearKey = parseLinearItemKey(item);
  if (linearKey !== null) {
    const held = world.linearIssues.get(linearKey);
    return held === undefined ? null : extractLinearOverlay(held, anchorMs);
  }
  const ghNumber = parseGitHubIssueKey(item, repository);
  if (ghNumber !== null) {
    const held = world.githubIssues.get(ghNumber);
    return held === undefined
      ? null
      : extractGitHubIssueOverlay(held, anchorMs);
  }
  return null;
}
