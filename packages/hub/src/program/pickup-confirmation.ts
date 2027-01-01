// Scope: the last read of an issue before the Hub offers it by itself, for a
// tracker that the Hub only lists every few minutes. What is stored of such an
// issue can be old in ways that no listing has shown yet, so the offer rests on
// this read alone: without an answer, or after any change, there is no offer.
// A read that fails keeps back its own issue only, for longer each time.
import type { HubClock } from "../core/clock.ts";
import { compareStrings } from "../core/viewer/sorted.ts";
import type { SourceRefresher } from "../intake/index.ts";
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

/** How long the reads for one offer may take together. Whoever else wants to
 * make an offer, such as a person's dispatch, waits for them. */
const READ_MS = 6_000;
/** The blockers of one issue that are read at the same time. */
const READS_AT_ONCE = 8;
/** The longest an issue waits after failed reads, however many. */
const LONGEST_WAIT_MS = 3_600_000;
/** After so many failures in a row the next issues wait too: these failures
 * open no circuit breaker, so a tracker that is down would otherwise be asked
 * for every ready issue. */
const FAILURES_IN_A_ROW = 10;
const FIRST_PAUSE_MS = 10_000;
/** After a spent quota these reads stay away for longer than the tracker asked, or the
 * tracker's own listing would find every opening taken. */
const FIRST_QUOTA_PAUSE_MS = 30_000;
const LONGEST_PAUSE_MS = 300_000;
/** The soonest an issue is tried again that was held back with others. */
const SHORTEST_WAIT_MS = 5_000;

/** What the evaluation went by. How much of each fact was read counts too: an
 * item keeps its last known labels when a read could not see them all. */
const judgedBy = (item: SourceItemView | undefined) =>
  item &&
  canonicalJson([
    item.state,
    item.workflow,
    item.closedAtMs,
    item.labels.toSorted(compareStrings),
    item.assignee,
    item.assigneeId,
    item.repositoryId,
    item.issueType ?? null,
    item.issueTypeUnread ?? false,
    Object.entries(item.families)
      .map(([name, { coverage }]) => [name, coverage])
      .toSorted(([a = ""], [b = ""]) => a.localeCompare(b)),
  ]);

interface Wait {
  readonly sinceMs: number;
  readonly untilMs: number;
  /** Failed tries in a row. A restart starts them anew. */
  readonly failures: number;
  readonly pullEvidence?: string;
  /** Whether it was held back with others, without a read of its own. */
  readonly isHeld?: boolean;
}

/** What the reads for one offer came to. A refusal before anything was sent
 * says nothing of the issue. */
type Reads =
  | { readonly kind: "read" | "overtaken" }
  | {
      readonly kind: "failed" | "unsent";
      /** When the tracker takes requests again, if it said so. */
      readonly quotaEndsAtMs: number | null;
    };

const readsOf = (
  answer: Awaited<ReturnType<SourceRefresher["confirm"]>>,
): Reads => {
  if (answer?.kind === "refreshed") return { kind: "read" };
  if (answer?.kind !== "unread") return { kind: "overtaken" };
  return {
    kind: answer.sent === false ? "unsent" : "failed",
    quotaEndsAtMs: answer.reason === "quota-wait" ? answer.holdUntilAtMs : null,
  };
};

export function createPickupConfirmation({
  storage,
  source,
  clock,
  retryMs,
}: {
  readonly storage: Pick<
    RecoveredHubStorage,
    "captureSourceTarget" | "sourceItem" | "sourceLinks"
  >;
  readonly source: Pick<IssueSource, "refresher" | "linear" | "jira">;
  readonly clock: Pick<HubClock, "wallMs">;
  /** How long an issue whose try led to no offer waits for the next one. Each
   * failed read in a row doubles it. */
  readonly retryMs: number;
}) {
  const { refresher } = source;
  const waits = new Map<string, Wait>();
  /** The issues whose wait had not ended when this evaluation began. */
  const waiting = new Set<string>();
  /** The issues whose turn has come after they were held back with others. */
  const heldBack = new Set<string>();
  /** Whether the held issues go last to first. Each spent quota turns it, so
   * issues that spend it stand in the way from one end only. */
  let isTurned = false;
  let quotaPauses = 0;
  let quotaSpentAtMs = 0;
  let failedInARow = 0;
  let pause = { sinceMs: 0, untilMs: 0 };
  let stopping: AbortSignal | undefined;
  /** Ends the reads of one evaluation. What is left goes to the next one. */
  let evaluation: AbortSignal | undefined;
  let isCut = false;

  function wait(workId: string, next: Omit<Wait, "sinceMs">): void {
    waits.set(workId, { sinceMs: clock.wallMs(), ...next });
    waiting.add(workId);
  }

  /** Read the issue, and then the blockers that the fresh answer names. The
   * storage refuses the offer when one of them turns out to be open. */
  async function readAll(
    issue: SourceTarget,
    signal: AbortSignal,
  ): Promise<Reads> {
    const read = async (target: SourceTarget) =>
      readsOf(await refresher.confirm?.(target, signal));
    const own = await read(issue);
    if (own.kind !== "read") return own;
    const blockers = storage
      .sourceLinks(issue.partition, issue.target)
      .filter(
        ({ relation, direction }) =>
          relation === "blocked-by" && direction === "outgoing",
      )
      .map(({ peer }) => ({ partition: peer.partition, target: peer.item }));
    const bad: Reads[] = [];
    const next = blockers.values();
    await Promise.all(
      Array.from({ length: READS_AT_ONCE }, async () => {
        for (const blocker of next) {
          const answer = await read(blocker);
          if (answer.kind !== "read") bad.push(answer);
          if (bad.length > 0) return;
        }
      }),
    );
    return bad.find(({ kind }) => kind === "failed") ?? bad[0] ?? own;
  }

  function pauseFor(ms: number, fromMs = 0): void {
    const sinceMs = clock.wallMs();
    const untilMs = Math.max(sinceMs, fromMs) + Math.min(LONGEST_PAUSE_MS, ms);
    pause = { sinceMs, untilMs: Math.max(untilMs, pause.untilMs) };
  }

  function noteFailure(workId: string, quotaEndsAtMs: number | null): void {
    const nowMs = clock.wallMs();
    const failures = failuresOf(workId) + 1;
    // After a quota's end the others go first, or this one would spend it anew.
    const fromMs = Math.max(nowMs, quotaEndsAtMs ?? 0);
    const untilMs = Math.min(
      fromMs + retryMs * 2 ** (failures - 1),
      nowMs + LONGEST_WAIT_MS,
    );
    wait(workId, { untilMs, failures });
    failedInARow += 1;
    if (failedInARow % FAILURES_IN_A_ROW === 0)
      pauseFor(FIRST_PAUSE_MS * 2 ** (failedInARow / FAILURES_IN_A_ROW - 1));
  }

  /** Keep these reads away from the tracker for a while after its quota ends. */
  function noteSpentQuota(quotaEndsAtMs: number): void {
    const nowMs = clock.wallMs();
    if (Math.abs(nowMs - quotaSpentAtMs) > LONGEST_WAIT_MS) quotaPauses = 0;
    quotaSpentAtMs = nowMs;
    pauseFor(FIRST_QUOTA_PAUSE_MS * 2 ** quotaPauses, quotaEndsAtMs);
    quotaPauses += 1;
    isTurned = !isTurned;
  }

  const failuresOf = (workId: string) => waits.get(workId)?.failures ?? 0;
  const hold = (workId: string, untilMs: number) =>
    wait(workId, { untilMs, failures: failuresOf(workId), isHeld: true });

  /** Whether the issue may be read in this evaluation. */
  function mayRead(workId: string): boolean {
    if (clock.wallMs() < pause.untilMs) {
      hold(workId, pause.untilMs);
      return false;
    }
    evaluation ??= AbortSignal.timeout(READ_MS);
    isCut ||= evaluation.aborted;
    return !evaluation.aborted;
  }

  /** The reads for one offer. Whatever the limit ended counts as failed. */
  async function readWithinLimit(target: SourceTarget): Promise<Reads> {
    const limit = AbortSignal.timeout(READ_MS);
    const reads = await readAll(
      target,
      stopping ? AbortSignal.any([stopping, limit]) : limit,
    );
    return limit.aborted && reads.kind !== "read" && reads.kind !== "failed"
      ? { kind: "failed", quotaEndsAtMs: null }
      : reads;
  }

  /** Set when the issue may be read again after what its reads came to. */
  function noteReads(workId: string, reads: Reads): Reads {
    const againAtMs = clock.wallMs() + retryMs;
    if (reads.kind === "failed") {
      noteFailure(workId, reads.quotaEndsAtMs);
      if (reads.quotaEndsAtMs !== null) noteSpentQuota(reads.quotaEndsAtMs);
    } else if (reads.kind === "unsent") {
      const soonestMs = Math.max(
        reads.quotaEndsAtMs ?? againAtMs,
        clock.wallMs() + SHORTEST_WAIT_MS,
      );
      hold(workId, Math.min(soonestMs, againAtMs));
    } else if (reads.kind === "read") {
      failedInARow = 0;
      wait(workId, { untilMs: againAtMs, failures: 0 });
    } else wait(workId, { untilMs: againAtMs, failures: failuresOf(workId) });
    return reads;
  }

  return {
    /** Called before each evaluation. */
    begins(signal: AbortSignal): void {
      stopping = signal;
      evaluation = undefined;
      isCut = false;
      waiting.clear();
      heldBack.clear();
      const nowMs = clock.wallMs();
      // The clock was set back, or no try followed for long.
      for (const [workId, { sinceMs, untilMs, failures, isHeld }] of waits)
        if (nowMs < sinceMs || nowMs >= untilMs + LONGEST_WAIT_MS)
          waits.delete(workId);
        else if (nowMs < untilMs) waiting.add(workId);
        else if (isHeld && failures === 0) heldBack.add(workId);
      if (nowMs < pause.sinceMs) pause = { sinceMs: 0, untilMs: 0 };
    },
    /** The offers in the order to try them. After others were held back, the
     * issues that failed go behind them, in the places these issues have. */
    inOrder<Offer extends { readonly workId: string }>(
      offers: readonly Offer[],
    ): readonly Offer[] {
      if (heldBack.size === 0) return offers;
      const isMine = ({ workId }: Offer) => waits.has(workId);
      const mine = offers.filter(isMine);
      const held = mine.filter(({ workId }) => heldBack.has(workId));
      const next = [
        ...(isTurned ? held.toReversed() : held),
        ...mine.filter(({ workId }) => !heldBack.has(workId)),
      ].values();
      return offers.map((offer) =>
        isMine(offer) ? (next.next().value ?? offer) : offer,
      );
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
      if (!mayRead(workId)) return undefined;
      const { kind } = noteReads(workId, await readWithinLimit(target));
      if (kind !== "read") return undefined;
      const now = storage.sourceItem(target.partition, target.target);
      return judgedBy(now) === judgedBy(item)
        ? storage.captureSourceTarget(target).watermark
        : undefined;
    },
    offered(workId: string): void {
      waits.delete(workId);
      waiting.delete(workId);
    },
    pullRefused(workId: string, pullEvidence: string) {
      const untilMs = clock.wallMs() + retryMs;
      wait(workId, { untilMs, failures: 0, pullEvidence });
    },
    waitsForPull(workId: string, evidence: () => string | undefined): boolean {
      const prior = waits.get(workId)?.pullEvidence;
      if (prior === undefined || !waiting.has(workId)) return false;
      if (prior === evidence()) return true;
      waits.delete(workId);
      waiting.delete(workId);
      return false;
    },
    /** Whether the issue still waits for its next try. Until then it counts as
     * one still to be read: an issue that seems ready has the managed base read
     * from GitHub in every evaluation. */
    waits: (workId: string): boolean =>
      waiting.has(workId) && waits.get(workId)?.pullEvidence === undefined,
    /** When the first issue that led to no offer may be read again. */
    retryAtMs(): number | null {
      const ends = [...waiting].flatMap(
        (workId) => waits.get(workId)?.untilMs ?? [],
      );
      if (isCut) ends.push(clock.wallMs());
      return ends.length === 0 ? null : Math.min(...ends);
    },
  };
}
