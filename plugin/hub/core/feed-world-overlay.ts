/**
 * Portable world-state overlay for `/feed` snapshots and changes
 * ([issue #3343](https://github.com/jig-harness/jig/issues/3343)).
 *
 * Applies extracted hub world overlays (`feed-world-extract.ts`) that are
 * strictly newer than a host's reported repository line onto that
 * repository's `HostRepoProjection`, eliminating tick-lag staleness without
 * making any live forge or tracker calls (ADR-0021).
 */
import type {
  LineNeed,
  LineQueued,
  LineReady,
  LineSession,
  LineSettled,
  LineWork,
} from "../../dispatch/lib/dashboard-contract.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type { HostRepoProjection, ReportedRepoLine } from "./feed-fold.ts";
import {
  extractPullOverlay,
  itemOverlayFor,
  lineAnchorMs,
  type PullCheckSummary,
  type PullOverlay,
  type RepoWorldTargets,
} from "./feed-world-extract.ts";

export type { RepoWorldTargets } from "./feed-world-extract.ts";

function updateCondition(
  conditions: LineReady["conditions"],
  name: string,
  met: boolean | null,
  fact: string,
): LineReady["conditions"] {
  return conditions.map((condition) =>
    condition.name === name ? { ...condition, met, fact } : condition,
  );
}

function reconcileFailingChecks(
  existing: readonly string[],
  checks: PullCheckSummary,
): string[] {
  if (!checks.hasNewer) return [...existing];
  const kept = new Set(
    existing.filter((name) => !checks.passingNewer.has(name)),
  );
  for (const name of checks.failing) kept.add(name);
  return [...kept].sort((a, b) => a.localeCompare(b));
}

interface ReadyPatch {
  readonly place: LineReady["place"];
  readonly lane: LineReady["lane"];
  readonly act: LineReady["act"];
  readonly waitingFor: LineReady["waitingFor"];
  readonly command: LineReady["command"];
  readonly says: string;
  readonly head?: string;
  readonly updates?: readonly {
    readonly name: string;
    readonly met: boolean | null;
    readonly fact: string;
  }[];
}

function readyTransitionForHeadOrMergeability(
  card: LineReady,
  overlay: PullOverlay,
): ReadyPatch | null {
  if (overlay.newerHead !== undefined && overlay.newerHead !== card.head) {
    const oldShort = card.head.slice(0, 7);
    const newShort = overlay.newerHead.slice(0, 7);
    return {
      head: overlay.newerHead,
      place: "coming",
      lane: null,
      act: null,
      waitingFor: "a re-drive",
      command: null,
      says: "its head moved past the head the drive verified (observed by hub), so the dispatcher re-drives it",
      updates: [
        {
          name: "converged",
          met: false,
          fact: "its drive converged at another head",
        },
        {
          name: "verified head",
          met: false,
          fact: `head ${newShort}, verified ${oldShort || "none"}`,
        },
      ],
    };
  }
  if (
    overlay.newerMergeable === false ||
    overlay.newerMergeStateStatus === "dirty"
  ) {
    return {
      place: "coming",
      lane: null,
      act: null,
      waitingFor: "a re-drive",
      command: null,
      says: "it conflicts with its base (observed by hub), so the dispatcher re-drives it",
      updates: [
        { name: "mergeable", met: false, fact: "mergeable CONFLICTING" },
      ],
    };
  }
  return null;
}

function readyTransitionForHoldOrReview(
  overlay: PullOverlay,
  failing: readonly string[],
): ReadyPatch | null {
  if (overlay.newerDraft === true) {
    return {
      place: "needs-you",
      lane: null,
      act: "mark-ready",
      waitingFor: null,
      command: null,
      says: "converted to draft (observed by hub): marking it ready summons the reviewers that skip drafts",
      updates: [{ name: "not a draft", met: false, fact: "a draft" }],
    };
  }
  if (overlay.newerCiHeld === true) {
    return {
      place: "needs-you",
      lane: null,
      act: "remove-label",
      waitingFor: null,
      command: null,
      says: "held by the CI hold label (observed by hub): removing it runs the checks again on this head",
      updates: [{ name: "not held", met: false, fact: "the CI hold label" }],
    };
  }
  if (overlay.hasNewerUnresolvedThread) {
    return {
      place: "needs-you",
      lane: null,
      act: "answer",
      waitingFor: null,
      command: null,
      says: "a review thread was opened after the drive converged (observed by hub): answer it, or re-arm the drive",
      updates: [
        {
          name: "no unresolved thread",
          met: false,
          fact: "unresolved review thread observed by hub",
        },
      ],
    };
  }
  if (overlay.reviews.newerChangesRequested.length > 0) {
    return {
      place: "needs-you",
      lane: null,
      act: "re-arm",
      waitingFor: null,
      command: null,
      says: `changes were requested by ${overlay.reviews.newerChangesRequested.join(", ")} (observed by hub): that reviewer re-reviews, or the drive is re-armed to address them`,
    };
  }
  if (overlay.checks.hasNewerFailing) {
    return {
      place: "needs-you",
      lane: null,
      act: "re-run-check",
      waitingFor: null,
      command: null,
      says: `a check failed on this head (${failing.join(", ")}, observed by hub): re-run it, or re-arm the drive`,
    };
  }
  return null;
}

function readyTransitionForChecksOrProtection(
  card: LineReady,
  overlay: PullOverlay,
): ReadyPatch | null {
  if (overlay.checks.hasNewerPending && card.place === "ready") {
    return {
      place: "stay",
      lane: null,
      act: null,
      waitingFor: "the checks running",
      command: null,
      says: "the checks are still running (observed by hub)",
    };
  }
  if (overlay.newerMergeStateStatus === "behind" && card.lane === "merge-now") {
    return {
      place: "ready",
      lane: "update-next",
      act: "update-branch",
      waitingFor: null,
      command: null,
      says: "the repository requires an up-to-date branch (observed by hub): updating moves its head, which costs a re-drive",
      updates: [
        {
          name: "protection lets it merge",
          met: false,
          fact: "merge state BEHIND",
        },
      ],
    };
  }
  if (
    overlay.newerMergeStateStatus === "blocked" &&
    card.lane === "merge-now"
  ) {
    return {
      place: "stay",
      lane: null,
      act: null,
      waitingFor: "branch protection",
      command: null,
      says: "branch protection blocks this pull request (observed by hub)",
      updates: [
        {
          name: "protection lets it merge",
          met: false,
          fact: "merge state BLOCKED",
        },
      ],
    };
  }
  if (overlay.newerDraft === false && card.act === "mark-ready") {
    return {
      place: "stay",
      lane: null,
      act: null,
      waitingFor: "the next tick",
      command: null,
      says: "marked ready for review (observed by hub); waiting for the next tick to verify readiness",
      updates: [{ name: "not a draft", met: true, fact: "ready for review" }],
    };
  }
  return null;
}

function applyHoldCondition(
  conditions: LineReady["conditions"],
  overlay: PullOverlay,
): LineReady["conditions"] {
  if (overlay.newerHeld === undefined) return conditions;
  const ciHeld = overlay.newerCiHeld === true;
  const person = overlay.newerHeld
    ? "; a person's hold label stands the dispatcher down, and the merge stays a person's"
    : "";
  return updateCondition(
    conditions,
    "not held",
    !ciHeld,
    `${ciHeld ? "the CI hold label" : "no CI hold label"}${person}`,
  );
}

function applyReadyPatch(card: LineReady, patch: ReadyPatch | null): LineReady {
  if (patch === null) return card;
  return {
    ...card,
    head: patch.head ?? card.head,
    place: patch.place,
    lane: patch.lane,
    says: patch.says,
    act: patch.act,
    waitingFor: patch.waitingFor,
    command: patch.command,
  };
}

function applyOverlayToReadyCard(
  card: LineReady,
  overlay: PullOverlay,
): LineReady {
  const failing = reconcileFailingChecks(card.failing, overlay.checks);
  const requested =
    overlay.reviews.newerApproved.size === 0
      ? card.requested
      : card.requested.filter(
          (login) => !overlay.reviews.newerApproved.has(login.toLowerCase()),
        );
  const patch =
    readyTransitionForHeadOrMergeability(card, overlay) ??
    readyTransitionForHoldOrReview(overlay, failing) ??
    readyTransitionForChecksOrProtection(card, overlay);

  let conditions = applyHoldCondition(
    card.conditions.map((condition) => ({ ...condition })),
    overlay,
  );
  for (const u of patch?.updates ?? []) {
    conditions = updateCondition(conditions, u.name, u.met, u.fact);
  }

  const held = overlay.newerHeld ?? card.held;
  const patched = applyReadyPatch(card, patch);
  return {
    ...patched,
    title: overlay.newerTitle ?? patched.title,
    ...(held === undefined ? {} : { held }),
    failing,
    requested,
    conditions,
    world: overlay.world,
  };
}

function settledEntryFor(input: {
  readonly repo: string;
  readonly target: string;
  readonly title: string | null;
  readonly url: string | null;
  readonly atMs: number;
  readonly how: string;
}): LineSettled {
  return {
    repo: input.repo,
    targets: [input.target],
    cause: null,
    title: input.title,
    url: input.url,
    question: null,
    at: isoFromMs(input.atMs),
    outcome: "left",
    by: "facts",
    who: null,
    via: null,
    option: null,
    recommended: null,
    how: input.how,
    answer: null,
  };
}

function hasRecentSettled(
  settled: readonly LineSettled[],
  targetLabel: string,
  atMs: number,
): boolean {
  return settled.some((entry) => {
    if (!entry.targets.includes(targetLabel)) return false;
    const entryMs = parseMs(entry.at);
    return Number.isFinite(entryMs) && entryMs >= atMs;
  });
}

function isPullEnded(overlay: PullOverlay): boolean {
  return overlay.endedAfterAnchor;
}

function pullEndHow(overlay: PullOverlay): string {
  return overlay.liveState === "merged"
    ? "merged on GitHub (observed by hub)"
    : "closed on GitHub (observed by hub)";
}

interface OverlayContext {
  readonly anchorMs: number;
  readonly repoSlug: string;
  readonly world: RepoWorldTargets;
  readonly getPull: (
    pr: number,
    reportedHead: string | null,
  ) => PullOverlay | null;
  readonly note: (ms: number) => void;
  readonly recordSettled: (entry: LineSettled, atMs: number) => void;
}

function overlayReadyCards(
  ctx: OverlayContext,
  cards: readonly LineReady[],
): LineReady[] {
  const out: LineReady[] = [];
  for (const card of cards) {
    const overlay = ctx.getPull(card.pr, card.head);
    if (overlay === null) {
      out.push(card);
      continue;
    }
    ctx.note(overlay.observedMs);
    if (isPullEnded(overlay)) {
      ctx.recordSettled(
        settledEntryFor({
          repo: card.repo,
          target: `PR #${card.pr}`,
          title: overlay.newerTitle ?? card.title,
          url: overlay.url ?? card.url,
          atMs: overlay.closedAtMs,
          how: pullEndHow(overlay),
        }),
        overlay.closedAtMs,
      );
      continue;
    }
    out.push(applyOverlayToReadyCard(card, overlay));
  }
  return out;
}

function overlayNeedPull(
  ctx: OverlayContext,
  need: LineNeed,
  pr: number,
): LineNeed | null {
  const overlay = ctx.getPull(pr, null);
  if (overlay === null) return need;
  ctx.note(overlay.observedMs);
  if (need.stage !== "followup" && isPullEnded(overlay)) {
    ctx.recordSettled(
      settledEntryFor({
        repo: need.repo,
        target: `PR #${pr}`,
        title: overlay.newerTitle ?? need.title,
        url: overlay.url ?? need.url,
        atMs: overlay.closedAtMs,
        how: pullEndHow(overlay),
      }),
      overlay.closedAtMs,
    );
    return null;
  }
  return {
    ...need,
    title: overlay.newerTitle ?? need.title,
    world: overlay.world,
  };
}

function overlayOneNeed(ctx: OverlayContext, need: LineNeed): LineNeed | null {
  if (need.pr !== null) return overlayNeedPull(ctx, need, need.pr);
  const issueOverlay = itemOverlayFor(
    need.item ?? need.target,
    ctx.repoSlug,
    ctx.world,
    ctx.anchorMs,
  );
  if (issueOverlay === null) return need;
  ctx.note(issueOverlay.observedMs);
  if (need.stage !== "followup" && issueOverlay.closed) {
    ctx.recordSettled(
      settledEntryFor({
        repo: need.repo,
        target: need.target,
        title: issueOverlay.newerTitle ?? need.title,
        url: need.url,
        atMs: issueOverlay.observedMs,
        how: "closed on tracker (observed by hub)",
      }),
      issueOverlay.observedMs,
    );
    return null;
  }
  return {
    ...need,
    title: issueOverlay.newerTitle ?? need.title,
    world: issueOverlay.world,
  };
}

function overlayQueuedPull(
  ctx: OverlayContext,
  queued: LineQueued,
  pr: number,
): LineQueued | null {
  const overlay = ctx.getPull(pr, null);
  if (overlay === null) return queued;
  ctx.note(overlay.observedMs);
  const isPostMerge = queued.stage === "followup" || queued.source === "merged";
  if (!isPostMerge && isPullEnded(overlay)) return null;
  const nextGroup =
    overlay.newerHeld === true && queued.group === "starts"
      ? "held"
      : queued.group;
  return {
    ...queued,
    group: nextGroup,
    title: overlay.newerTitle ?? queued.title,
    world: overlay.world,
  };
}

function overlayOneQueued(
  ctx: OverlayContext,
  queued: LineQueued,
): LineQueued | null {
  if (queued.pr !== null) return overlayQueuedPull(ctx, queued, queued.pr);
  const issueOverlay = itemOverlayFor(
    queued.item ?? queued.target,
    ctx.repoSlug,
    ctx.world,
    ctx.anchorMs,
  );
  if (issueOverlay === null) return queued;
  ctx.note(issueOverlay.observedMs);
  if (queued.stage !== "followup" && issueOverlay.closed) {
    ctx.recordSettled(
      settledEntryFor({
        repo: queued.repo,
        target: queued.target,
        title: issueOverlay.newerTitle ?? queued.title,
        url: queued.url,
        atMs: issueOverlay.observedMs,
        how: "closed on tracker (observed by hub)",
      }),
      issueOverlay.observedMs,
    );
    return null;
  }
  return {
    ...queued,
    title: issueOverlay.newerTitle ?? queued.title,
    world: issueOverlay.world,
  };
}

function overlayOneSession(
  ctx: OverlayContext,
  session: LineSession,
): LineSession {
  if (session.pr !== null) {
    const overlay = ctx.getPull(session.pr, null);
    if (overlay === null) return session;
    ctx.note(overlay.observedMs);
    return {
      ...session,
      title: overlay.newerTitle ?? session.title,
      world: overlay.world,
    };
  }
  const issueOverlay = itemOverlayFor(
    session.item ?? session.target,
    ctx.repoSlug,
    ctx.world,
    ctx.anchorMs,
  );
  if (issueOverlay === null) return session;
  ctx.note(issueOverlay.observedMs);
  return {
    ...session,
    title: issueOverlay.newerTitle ?? session.title,
    world: issueOverlay.world,
  };
}

function advanceObservedAt(prevIso: string, observedMs: number): string {
  const prevMs = parseMs(prevIso);
  return !Number.isFinite(prevMs) || observedMs > prevMs
    ? isoFromMs(observedMs)
    : prevIso;
}

function overlayOneWork(ctx: OverlayContext, item: LineWork): LineWork {
  if (item.pr !== null) {
    const overlay = ctx.getPull(item.pr, item.head);
    if (overlay === null) return item;
    ctx.note(overlay.observedMs);
    return {
      ...item,
      head: overlay.newerHead ?? item.head,
      observedAt: advanceObservedAt(item.observedAt, overlay.observedMs),
      world: overlay.world,
    };
  }
  const issueOverlay = itemOverlayFor(
    item.item,
    ctx.repoSlug,
    ctx.world,
    ctx.anchorMs,
  );
  if (issueOverlay === null) return item;
  ctx.note(issueOverlay.observedMs);
  return {
    ...item,
    observedAt: advanceObservedAt(item.observedAt, issueOverlay.observedMs),
    priority: issueOverlay.priority ?? item.priority,
    world: issueOverlay.world,
  };
}

function overlayRepoLineWithWorld(
  repository: string,
  line: ReportedRepoLine,
  reportedAt: number,
  world: RepoWorldTargets,
): ReportedRepoLine {
  if (
    world.pulls.size === 0 &&
    world.githubIssues.size === 0 &&
    world.linearIssues.size === 0
  ) {
    return line;
  }

  const anchorMs = lineAnchorMs(line, reportedAt);
  const pullCache = new Map<string, PullOverlay | null>();
  const settled = [...line.settled];
  let changed = false;
  let maxObservedMs = 0;

  const ctx: OverlayContext = {
    anchorMs,
    repoSlug: line.repo.slug ?? repository,
    world,
    getPull: (pr, reportedHead) => {
      const cacheKey = `${pr}:${reportedHead ?? ""}`;
      if (pullCache.has(cacheKey)) return pullCache.get(cacheKey) ?? null;
      const held = world.pulls.get(pr);
      const extracted =
        held === undefined
          ? null
          : extractPullOverlay(held, anchorMs, reportedHead);
      pullCache.set(cacheKey, extracted);
      return extracted;
    },
    note: (ms) => {
      changed = true;
      maxObservedMs = Math.max(maxObservedMs, ms);
    },
    recordSettled: (entry, atMs) => {
      const label = entry.targets[0];
      if (label !== undefined && !hasRecentSettled(settled, label, atMs))
        settled.push(entry);
    },
  };

  const ready = overlayReadyCards(ctx, line.ready);
  const needs = line.needs
    .map((need) => overlayOneNeed(ctx, need))
    .filter((need): need is LineNeed => need !== null);
  const queue = line.queue
    .map((queued) => overlayOneQueued(ctx, queued))
    .filter((queued): queued is LineQueued => queued !== null);
  const carried = line.carried.filter((entry) => {
    const overlay = ctx.getPull(entry.pr, null);
    if (overlay === null || !isPullEnded(overlay)) return true;
    ctx.note(overlay.observedMs);
    return false;
  });
  const sessions = line.sessions.map((session) =>
    overlayOneSession(ctx, session),
  );
  const work = line.work?.map((item) => overlayOneWork(ctx, item));

  if (!changed) return line;
  settled.sort((a, b) => b.at.localeCompare(a.at));
  return {
    ...line,
    repo: { ...line.repo, worldObservedAt: isoFromMs(maxObservedMs) },
    sessions,
    needs,
    queue,
    ready,
    carried,
    settled,
    ...(work === undefined ? {} : { work }),
  };
}

/**
 * Overlays newer hub world facts onto a `HostRepoProjection`, preserving
 * per-host ledgers, pickups and launches verbatim.
 */
export function overlayProjectionWithWorld(
  projection: HostRepoProjection,
  world: RepoWorldTargets,
): HostRepoProjection {
  if (projection.line === null) return projection;
  const overlaid = overlayRepoLineWithWorld(
    projection.repository,
    projection.line,
    projection.reportedAt,
    world,
  );
  return overlaid === projection.line
    ? projection
    : { ...projection, line: overlaid };
}
