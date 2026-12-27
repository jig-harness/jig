// Each pass checks marked and changed issues before continuing the open list.
import { ok } from "../core/outcome.ts";
import {
  type CapturedTarget,
  type CoverageGapReason,
  trackerPartition,
} from "../storage/index.ts";
import type {
  LinearBackfill,
  LinearChanges,
  LinearListingProgress,
} from "../storage/linear-listing-progress.ts";
import { reportReadFailure } from "./defect.ts";
import { notifyWork, type WorkNotice } from "./drain.ts";
import {
  ENDS_PASS,
  type IssueLister,
  type ListingResult,
} from "./issue-listing.ts";
import type {
  LinearIssueSelection,
  LinearListedIssues,
  LinearReader,
} from "./linear-reader.ts";
import type { RefreshResult, SourceRefresher } from "./refresh.ts";
import type { StoragePort } from "./storage-port.ts";

const BACKFILL_PAGES = 10;
const POLL_PAGES = 4;
const DIRECT_READS = 100;
/** Overlap each update window for clock skew and equal timestamps. */
const CHANGE_OVERLAP_MS = 300_000;

interface LinearListingOptions extends WorkNotice {
  readonly organizationId: string;
  readonly storage: WorkNotice["storage"] &
    StoragePort<
      | "captureIssueListing"
      | "issuesToRead"
      | "linearListingProgress"
      | "recordLinearListingProgress"
    >;
  readonly reader: Pick<LinearReader, "openIssues">;
  readonly refresher: Pick<SourceRefresher, "refreshUnmoved" | "settle">;
  readonly pickupLabel?: string | undefined;
  /** Whether the team's issues go to a repository, so that they are offered. */
  readonly isMapped: (teamId: string) => boolean;
  /** When the source credential last proved readable, for clearing old access holds. */
  readonly accessRestoredAtMs?: () => number | undefined;
  /** Stop the pass on an issue-level `access-missing` (for trackers where a single
   * missing issue reports `absent` or `not-visible` instead). */
  readonly stopOnAccessMissing?: boolean;
}

interface PollPass {
  readonly teamId: string;
  readonly signal: AbortSignal;
  read: number;
  direct: number;
  accessStopped?: boolean;
}

type PagePosition = Pick<LinearChanges, "cursor" | "authorityGeneration">;

type PageStop = { readonly stop: "retry" | "restart" };
type PageResult =
  | { readonly page: LinearListedIssues; readonly since: number }
  | PageStop;
type ChangeWindow = Pick<LinearChanges, "sinceMs" | "throughMs">;

export function createLinearIssueLister(
  options: LinearListingOptions,
): IssueLister {
  const { storage, reader, refresher, nowMs, isMapped } = options;
  const partition = trackerPartition(options.organizationId);

  function report(cause: string) {
    options.onDefect?.({ stage: "refresh", partition, cause });
  }

  function stopped(pass: PollPass, result: RefreshResult | undefined) {
    if (result?.kind === "refused") {
      report(result.code);
      return true;
    }
    if (result?.kind !== "unread") return false;
    if (
      options.stopOnAccessMissing === true &&
      result.reason === "access-missing"
    ) {
      pass.accessStopped = true;
      return true;
    }
    return ENDS_PASS.includes(result.reason);
  }

  async function settleIssue(
    pass: PollPass,
    page: LinearListedIssues,
    captured: CapturedTarget,
    foreground: boolean,
  ) {
    const found = page.facts.get(captured.target);
    if (found?.coverage === "complete")
      return await refresher.settle(captured, ok(found));
    if (pass.direct >= DIRECT_READS) return "paused";
    pass.direct += 1;
    return await refresher.refreshUnmoved(
      captured,
      pass.signal,
      foreground ? "poll" : undefined,
    );
  }

  /** Apply only facts that were read after the target's latest delivery. */
  async function settlePage(
    pass: PollPass,
    page: LinearListedIssues,
    due: readonly CapturedTarget[],
    watermarks: ReadonlyMap<string, number>,
    foreground: boolean,
  ) {
    let settled = false;
    try {
      for (const captured of due) {
        if (pass.signal.aborted) return false;
        if ((watermarks.get(captured.target) ?? 0) !== captured.watermark)
          continue;
        const result = await settleIssue(pass, page, captured, foreground);
        if (result === "paused" || stopped(pass, result)) return false;
        if (result === undefined) continue;
        pass.read += 1;
        settled ||= result.kind === "refreshed";
      }
    } finally {
      if (settled) await notifyWork(options, partition, pass.signal);
    }
    return true;
  }

  async function readPage(
    pass: PollPass,
    position?: PagePosition,
    selection?: LinearIssueSelection,
  ): Promise<PageResult> {
    const { teamId, signal } = pass;
    const { since, watermarks } = await storage.captureIssueListing(
      partition,
      teamId,
    );
    const answer = await reader.openIssues(
      teamId,
      position?.cursor ?? null,
      signal,
      selection,
    );
    if (!answer.ok) {
      if (
        options.stopOnAccessMissing === true &&
        answer.failure.code === "access-missing"
      )
        pass.accessStopped = true;
      reportReadFailure(
        options.onDefect,
        partition,
        { kind: "issues", namespace: teamId },
        answer.failure,
      );
      return stopFor(answer.failure.code);
    }
    const page = answer.value;
    if (position && position.authorityGeneration !== page.authorityGeneration)
      return { stop: "restart" };
    const foreground = selection !== undefined;
    const due = await storage.issuesToRead({
      partition,
      namespace: teamId,
      since,
      issues: page.issues,
      complete: false,
      ignoreBudgetHold: foreground,
      accessRestoredAtMs: options.accessRestoredAtMs?.(),
      nowMs: nowMs(),
    });
    const settled = await settlePage(pass, page, due, watermarks, foreground);
    return settled ? { page, since } : { stop: "retry" };
  }

  async function marked(pass: PollPass) {
    const { teamId, signal } = pass;
    const label = options.pickupLabel;
    if (label === undefined || !isMapped(teamId)) return true;
    let position: PagePosition | undefined;
    for (let count = 0; count < POLL_PAGES && !signal.aborted; count += 1) {
      const result = await readPage(pass, position, { label });
      if ("stop" in result) return false;
      const { next: cursor, authorityGeneration } = result.page;
      if (cursor === null) return true;
      position = { cursor, authorityGeneration };
    }
    return false;
  }

  async function scanChanges(
    pass: PollPass,
    window: ChangeWindow,
    resumed: LinearChanges | undefined,
  ) {
    let next = resumed;
    for (
      let count = 0;
      count < POLL_PAGES && !pass.signal.aborted;
      count += 1
    ) {
      const result = await readPage(pass, next, window);
      if ("stop" in result)
        return { next: changeRetry(result, next), short: true };
      const { next: cursor, authorityGeneration } = result.page;
      next = { ...window, cursor, authorityGeneration };
      if (cursor === null) return { next, short: false };
    }
    return { next, short: true };
  }

  async function changes(pass: PollPass, previous: LinearChanges | undefined) {
    const now = nowMs();
    const last = previous?.throughMs ?? now;
    // A wall clock that stepped back cannot move the checkpoint backwards.
    if (last > now) return { next: previous, short: true };
    const resumed = previous?.cursor ? previous : undefined;
    if (resumed && last < now) {
      // Check the head even when an older change window still has unread pages.
      const head = await readPage(pass, undefined, {
        sinceMs: last,
        throughMs: now,
      });
      if ("stop" in head) return { next: previous, short: true };
    }
    const { sinceMs, throughMs } = resumed ?? {
      sinceMs: Math.max(0, last - CHANGE_OVERLAP_MS),
      throughMs: now,
    };
    const result = await scanChanges(pass, { sinceMs, throughMs }, resumed);
    return { ...result, next: result.next ?? previous };
  }

  async function reconcile(pass: PollPass, progress: LinearBackfill) {
    const { teamId, signal } = pass;
    const missing = await storage.issuesToRead({
      partition,
      namespace: teamId,
      issues: [],
      presentIds: progress.presentIds,
      since: progress.since,
      complete: true,
      accessRestoredAtMs: options.accessRestoredAtMs?.(),
      nowMs: nowMs(),
    });
    for (const target of missing.slice(0, DIRECT_READS)) {
      if (signal.aborted) return false;
      const result = await refresher.refreshUnmoved(target, signal);
      if (stopped(pass, result)) return false;
      if (result !== undefined) pass.read += 1;
    }
    return missing.length <= DIRECT_READS;
  }

  async function scanBackfill(
    pass: PollPass,
    previous: LinearBackfill | undefined,
  ) {
    const { signal } = pass;
    let next = previous;
    const present = new Set(previous?.presentIds);
    for (let count = 0; count < BACKFILL_PAGES && !signal.aborted; count += 1) {
      const result = await readPage(pass, next);
      if ("stop" in result)
        return {
          next: result.stop === "restart" ? undefined : withIds(next, present),
          short: true,
        };
      const { next: cursor, authorityGeneration, issues } = result.page;
      for (const { itemId } of issues) present.add(itemId);
      next = {
        cursor,
        authorityGeneration,
        since: next?.since ?? result.since,
        presentIds: [],
      };
      if (cursor === null) break;
    }
    return { next: withIds(next, present), short: false };
  }

  async function backfill(
    pass: PollPass,
    previous: LinearBackfill | undefined,
  ) {
    const result =
      previous?.cursor === null
        ? { next: previous, short: false }
        : await scanBackfill(pass, previous);
    const progress = result.next;
    if (progress?.cursor !== null || pass.signal.aborted || pass.accessStopped)
      return result;
    const done = await reconcile(pass, progress);
    return { next: done ? undefined : progress, short: !done };
  }

  return {
    async list(teamId, signal): Promise<ListingResult> {
      const pass: PollPass = { teamId, signal, read: 0, direct: 0 };
      const previous = await storage.linearListingProgress(partition, teamId);
      const markedComplete = await marked(pass);
      const updated = pass.accessStopped
        ? { next: previous.changes, short: true }
        : await changes(pass, previous.changes);
      pass.direct = 0;
      const broad = pass.accessStopped
        ? { next: previous.backfill, short: true }
        : await backfill(pass, previous.backfill);
      const progress: LinearListingProgress = {
        ...(updated.next ? { changes: updated.next } : {}),
        ...(broad.next ? { backfill: broad.next } : {}),
      };
      if (
        updated.next !== previous.changes ||
        broad.next !== previous.backfill
      ) {
        const saved = await storage.recordLinearListingProgress(
          partition,
          teamId,
          progress,
          nowMs(),
        );
        if (!saved.ok) report(saved.code);
      }
      return {
        read: pass.read,
        // A hold on background traffic cannot delay checking the priority lane.
        holdUntilAtMs: null,
        ...(!markedComplete || updated.short || broad.short
          ? { short: true }
          : {}),
      };
    },
  };
}

function withIds(
  next: LinearBackfill | undefined,
  present: ReadonlySet<string>,
) {
  return next && { ...next, presentIds: [...present] };
}

function changeRetry(result: PageStop, next: LinearChanges | undefined) {
  return next && result.stop === "restart"
    ? { ...next, cursor: null, throughMs: next.sinceMs }
    : next;
}

const RESET_CURSOR: readonly CoverageGapReason[] = [
  "outside-scope",
  "not-visible",
  "invalid-reply",
  "incomplete-read",
];

const stopFor = (code: CoverageGapReason): PageStop => ({
  stop: RESET_CURSOR.includes(code) ? "restart" : "retry",
});
