// Scope: bring stale targets up to date. Each is read again through its
// trusted reader and committed against the fence taken before the read, so an
// answer older than the newest delivery is never kept. A read that gives no
// facts leaves a coverage gap instead of silence.
import type {
  CapturedTarget,
  CoverageGapReason,
  SourceTarget,
  StorageRefusal,
} from "../storage/index.ts";
import { type DrainStorage, notifyWork, type WorkNotice } from "./drain.ts";
import type { ReadOutcome, SourceReader, TargetAnswer } from "./read.ts";
import type { StoragePort } from "./storage-port.ts";
import { targetNamespace } from "./targets.ts";

export type RefreshStorage = StoragePort<
  | "captureSourceTarget"
  | "recordTrustedRead"
  | "pendingSourceRefreshes"
  | "recordCoverageGap"
> &
  DrainStorage;

export interface RefreshOptions extends WorkNotice {
  readonly storage: RefreshStorage;
  readonly readers: readonly SourceReader[];
  /** The most reads one refresh makes when the source keeps moving. */
  readonly maxReads?: number;
}

export type RefreshResult =
  | { readonly kind: "refreshed" }
  /** No facts changed. A coverage gap names the reason. */
  | {
      readonly kind: "unread";
      readonly reason: CoverageGapReason;
      readonly holdUntilAtMs: number | null;
    }
  /** The storage could not take the answer, nor a gap. */
  | { readonly kind: "refused"; readonly code: StorageRefusal };

export interface RefreshPass {
  readonly results: readonly (SourceTarget & {
    readonly result: RefreshResult;
  })[];
  /** Targets left alone: their hold has not ended, or nothing changed since a
   * read that would only repeat. */
  readonly held: number;
}

export interface SourceRefresher {
  /** Read one target again. Calls during a read share its result. */
  refresh(target: SourceTarget, signal?: AbortSignal): Promise<RefreshResult>;
  /** Commit an answer read since `captured`, or the gap it leaves. Undefined
   * when a newer delivery overtook it. */
  settle(
    captured: CapturedTarget,
    answer: ReadOutcome<TargetAnswer>,
  ): Promise<RefreshResult | undefined>;
  /** One pass over the targets that wait for a read, oldest first. */
  refreshPending(
    partition: string,
    options: { readonly limit: number; readonly signal?: AbortSignal },
  ): Promise<RefreshPass>;
}

const MAX_READS = 3;
const MAX_PENDING = 500;

/** Reasons that another read of an unchanged target would only meet again. */
const REPEATING: ReadonlySet<CoverageGapReason> = new Set([
  "access-missing",
  "defect",
  "incomplete-read",
  "invalid-reply",
  "key-unregistered",
  "not-visible",
  "outside-scope",
]);
/** How long such a target rests when no new delivery names it. */
const REST_MS = 3_600_000;

const keyOf = ({ partition, target }: SourceTarget) =>
  JSON.stringify([partition, target]);

export function createSourceRefresher(
  options: RefreshOptions,
): SourceRefresher {
  const { storage, readers, nowMs } = options;
  const maxReads = options.maxReads ?? MAX_READS;
  const inFlight = new Map<string, Promise<RefreshResult>>();
  const resting = new Map<string, { watermark: number; untilMs: number }>();

  async function leaveGap(
    { partition, target }: SourceTarget,
    reason: CoverageGapReason,
    holdUntilAtMs: number | null,
  ): Promise<RefreshResult> {
    const decision = await storage.recordCoverageGap({
      partition,
      target,
      reason,
      holdUntilAtMs,
      observedAtMs: nowMs(),
    });
    return decision.ok
      ? { kind: "unread", reason, holdUntilAtMs }
      : { kind: "refused", code: decision.code };
  }

  async function settle(
    captured: CapturedTarget,
    answer: ReadOutcome<TargetAnswer>,
  ): Promise<RefreshResult | undefined> {
    if (!answer.ok)
      return await leaveGap(
        captured,
        answer.failure.code,
        answer.failure.holdUntilAtMs,
      );
    // Only a completed scan may remove a row, so absence is a gap here.
    if (answer.value.kind === "absent")
      return await leaveGap(captured, "not-visible", null);
    const { sourceUpdatedAtMs, coverage, reads, links } = answer.value;
    const decision = await storage.recordTrustedRead({
      captured,
      sourceUpdatedAtMs,
      coverage,
      reads,
      ...(links.length === 0 ? {} : { links }),
    });
    if (decision.ok) return { kind: "refreshed" };
    return decision.code === "stale-evidence"
      ? undefined
      : { kind: "refused", code: decision.code };
  }

  /** Read until an answer holds. A comparison that moved between two pages and
   * a delivery that landed during the read both ask for another read. */
  async function readAndSettle(
    target: SourceTarget,
    signal: AbortSignal | undefined,
  ): Promise<RefreshResult> {
    const reader = readers.find((candidate) =>
      candidate.subjectOf(target.partition, targetNamespace(target)),
    );
    if (!reader) return await leaveGap(target, "outside-scope", null);
    let moved: CoverageGapReason = "stale-evidence";
    for (let reads = 0; reads < maxReads; reads += 1) {
      const { partition } = target;
      const captured = await storage.captureSourceTarget({
        partition,
        target: target.target,
      });
      const answer = await reader.read(target, signal);
      if (!answer.ok && answer.failure.code === "source-moved") {
        moved = "source-moved";
        continue;
      }
      const result = await settle(captured, answer);
      if (result) return result;
      moved = "stale-evidence";
    }
    return await leaveGap(target, moved, null);
  }

  async function attempt(
    target: SourceTarget,
    signal: AbortSignal | undefined,
  ): Promise<RefreshResult> {
    const { partition } = target;
    try {
      const result = await readAndSettle(target, signal);
      if (result.kind === "refreshed") await notifyWork(options, partition);
      return result;
    } catch (error) {
      options.onDefect?.({ stage: "refresh", partition, cause: error });
      return await leaveGap(target, "defect", null);
    }
  }

  async function run(
    target: SourceTarget,
    signal: AbortSignal | undefined,
  ): Promise<RefreshResult> {
    const { watermark } = await storage.captureSourceTarget(target);
    const result = await attempt(target, signal);
    if (result.kind === "unread" && REPEATING.has(result.reason))
      resting.set(keyOf(target), { watermark, untilMs: nowMs() + REST_MS });
    else resting.delete(keyOf(target));
    return result;
  }

  /** Whether a read of this target would only repeat the last one. */
  async function rests(target: SourceTarget, now: number): Promise<boolean> {
    const last = resting.get(keyOf(target));
    if (last === undefined || now >= last.untilMs) return false;
    const { watermark } = await storage.captureSourceTarget(target);
    return watermark === last.watermark;
  }

  function refresh(
    target: SourceTarget,
    signal?: AbortSignal,
  ): Promise<RefreshResult> {
    const key = keyOf(target);
    const running = inFlight.get(key);
    if (running !== undefined) return running;
    const started = run(target, signal).finally(() => inFlight.delete(key));
    inFlight.set(key, started);
    return started;
  }

  return {
    refresh,
    settle,
    async refreshPending(partition, { limit, signal }) {
      const now = nowMs();
      // Resting targets must not fill the page and hide the ones behind them.
      const page = Math.min(limit + resting.size, MAX_PENDING);
      const results: RefreshPass["results"][number][] = [];
      let held = 0;
      for (const {
        target,
        holdUntilAtMs,
      } of await storage.pendingSourceRefreshes(partition, page)) {
        if (signal?.aborted || results.length === limit) break;
        const pending = { partition, target };
        if ((holdUntilAtMs ?? 0) > now || (await rests(pending, now))) {
          held += 1;
          continue;
        }
        const result = await refresh(pending, signal);
        results.push({ ...pending, result });
      }
      return { results, held };
    },
  };
}
