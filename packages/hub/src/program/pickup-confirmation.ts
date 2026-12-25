// Scope: the last read of an issue before the Hub offers it by itself, for a
// tracker that the Hub only lists every few minutes. What is stored of such an
// issue can be old in ways that no listing has shown yet, so the offer rests on
// this read alone: without an answer, or after any change, there is no offer.
import type { HubClock } from "../core/clock.ts";
import type {
  PickupIssue,
  RecoveredHubStorage,
  SourceItemView,
  SourceTarget,
} from "../storage/index.ts";
import { canonicalJson } from "../storage/records.ts";
import {
  type IssueSource,
  isTrackerReadable,
  trackerOf,
} from "./issue-offers.ts";

/** What the evaluation went by. How much of each fact was read counts too: an
 * item keeps its last known labels when a read could not see them all. */
const judgedBy = (item: SourceItemView | undefined) =>
  item &&
  canonicalJson([
    item.state,
    item.workflow,
    item.closedAtMs,
    item.labels.toSorted(),
    item.assignee,
    item.assigneeId,
    item.repositoryId,
    item.issueType ?? null,
    item.issueTypeUnread ?? false,
    Object.entries(item.families)
      .map(([name, { coverage }]) => [name, coverage])
      .toSorted(([a = ""], [b = ""]) => a.localeCompare(b)),
  ]);

export function createPickupConfirmation({
  storage,
  source,
  clock,
  retryMs,
  readMs,
}: {
  readonly storage: Pick<
    RecoveredHubStorage,
    "captureSourceTarget" | "sourceItem" | "sourceLinks"
  >;
  readonly source: Pick<IssueSource, "refresher" | "linear" | "jira">;
  readonly clock: Pick<HubClock, "wallMs">;
  /** How long an issue whose try led to no offer waits for the next one. */
  readonly retryMs: number;
  /** How long the reads of one evaluation may take together. They keep other
   * offers waiting. */
  readonly readMs: number;
}) {
  const { refresher } = source;
  /** When each issue was last read for an offer that did not follow. */
  const tried = new Map<string, number>();
  let stopping: AbortSignal | undefined;
  let limit: AbortSignal | undefined;

  const read = async (target: SourceTarget, signal: AbortSignal) =>
    (await refresher.confirm?.(target, signal))?.kind === "refreshed";

  /** The storage refuses the offer when a blocker turns out to be open. */
  async function readBlockers(
    { partition, target }: SourceTarget,
    signal: AbortSignal,
  ): Promise<boolean> {
    for (const link of storage.sourceLinks(partition, target)) {
      if (link.relation !== "blocked-by" || link.direction !== "outgoing")
        continue;
      const { partition: peerPartition, item } = link.peer;
      if (!(await read({ partition: peerPartition, target: item }, signal)))
        return false;
    }
    return true;
  }

  return {
    /** Called before each evaluation. */
    begins(signal: AbortSignal): void {
      stopping = signal;
      limit = undefined;
      const nowMs = clock.wallMs();
      for (const [workId, atMs] of tried)
        if (nowMs < atMs || nowMs - atMs >= retryMs) tried.delete(workId);
    },
    /** The evidence an offer of the issue may rest on. Undefined when it may
     * not be offered now. */
    async confirm(
      target: SourceTarget,
      { workId, item, watermark }: PickupIssue,
    ): Promise<number | undefined> {
      const tracker = trackerOf(source, workId.split(":")[1]);
      if (!tracker?.readsBeforeOffer) return watermark;
      if (!isTrackerReadable(tracker)) return undefined;
      tried.set(workId, clock.wallMs());
      limit ??= AbortSignal.timeout(readMs);
      const signal = stopping ? AbortSignal.any([stopping, limit]) : limit;
      if (signal.aborted) return undefined;
      if (!(await read(target, signal))) return undefined;
      if (!(await readBlockers(target, signal))) return undefined;
      const now = storage.sourceItem(target.partition, target.target);
      return judgedBy(now) === judgedBy(item)
        ? storage.captureSourceTarget(target).watermark
        : undefined;
    },
    offered: (workId: string) => void tried.delete(workId),
    /** Whether a try led to no offer within the last `retryMs`. Until then the
     * issue counts as one still to be read: an issue that seems ready has the
     * managed base read from GitHub in every evaluation. */
    waits: (workId: string): boolean => tried.has(workId),
    /** When the first issue that led to no offer may be read again. */
    retryAtMs: (): number | null =>
      tried.size === 0 ? null : Math.min(...tried.values()) + retryMs,
  };
}
