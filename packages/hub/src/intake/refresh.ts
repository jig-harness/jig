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
import { faultKind } from "./defect.ts";
import { type DrainStorage, notifyWork, type WorkNotice } from "./drain.ts";
import type { ReadOutcome, SourceReader, TargetAnswer } from "./read.ts";
import type { StoragePort } from "./storage-port.ts";
import { targetNamespace } from "./targets.ts";

export type RefreshStorage = StoragePort<
  | "captureSourceTarget"
  | "recordTrustedRead"
  | "recordTrustedAbsence"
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
  /** The source does not have the item and the Hub keeps no row of it. */
  | { readonly kind: "absent" }
  /** No facts changed. A coverage gap names the reason. */
  | {
      readonly kind: "unread";
      readonly reason: CoverageGapReason;
      readonly holdUntilAtMs: number | null;
    }
  /** The storage could not take the answer, nor a gap. */
  | { readonly kind: "refused"; readonly code: StorageRefusal };

export type RefreshPass = readonly (SourceTarget & {
  readonly result: RefreshResult;
})[];

export interface SourceRefresher {
  /** Read one target again. Calls during a read share its result. */
  refresh(target: SourceTarget, signal?: AbortSignal): Promise<RefreshResult>;
  /** Commit an answer read since `captured`, or the gap it leaves. Undefined
   * when a newer delivery overtook it. */
  settle(
    captured: CapturedTarget,
    answer: ReadOutcome<TargetAnswer>,
  ): Promise<RefreshResult | undefined>;
  /** One pass over the targets whose read is due. The storage leaves out those
   * whose hold has not ended. A spent quota ends the pass. */
  refreshPending(
    partition: string,
    options: { readonly limit: number; readonly signal?: AbortSignal },
  ): Promise<RefreshPass>;
}

const MAX_READS = 3;
const MAX_PENDING = 500;
/** The longest a target waits before it is read again, whatever was named. */
const MAX_HOLD_MS = 3_600_000;

/** How long a target waits when the failure names no time. Another read of it
 * would only meet the same answer. A newer delivery ends the wait. */
const HOLD_MS: Partial<Record<CoverageGapReason, number>> = {
  "access-missing": MAX_HOLD_MS,
  defect: MAX_HOLD_MS,
  "incomplete-read": MAX_HOLD_MS,
  "invalid-reply": MAX_HOLD_MS,
  "key-unregistered": MAX_HOLD_MS,
  "not-visible": MAX_HOLD_MS,
  "outside-scope": MAX_HOLD_MS,
  "quota-wait": 300_000,
};

function holdFor(
  reason: CoverageGapReason,
  named: number | null,
  nowMs: number,
): number | null {
  if (named !== null) return Math.min(named, nowMs + MAX_HOLD_MS);
  const wait = HOLD_MS[reason];
  return wait === undefined ? null : nowMs + wait;
}

const keyOf = ({ partition, target }: SourceTarget) =>
  JSON.stringify([partition, target]);

export function createSourceRefresher(
  options: RefreshOptions,
): SourceRefresher {
  const { storage, readers, nowMs } = options;
  const maxReads = options.maxReads ?? MAX_READS;
  const inFlight = new Map<string, Promise<RefreshResult>>();

  async function leaveGap(
    { partition, target }: SourceTarget,
    reason: CoverageGapReason,
    named: number | null,
  ): Promise<RefreshResult> {
    const observedAtMs = nowMs();
    const holdUntilAtMs = holdFor(reason, named, observedAtMs);
    const decision = await storage.recordCoverageGap({
      partition,
      target,
      reason,
      holdUntilAtMs,
      observedAtMs,
    });
    return decision.ok
      ? { kind: "unread", reason, holdUntilAtMs }
      : { kind: "refused", code: decision.code };
  }

  /** An item without a row is settled by its absence. Only a completed scan may
   * remove a row, so absence is a gap where one is kept. */
  async function settleAbsence(
    captured: CapturedTarget,
  ): Promise<RefreshResult | undefined> {
    const decision = await storage.recordTrustedAbsence({
      captured,
      verifiedAtMs: nowMs(),
    });
    if (decision.ok) return { kind: "absent" };
    if (decision.code === "stale-evidence") return undefined;
    return decision.code === "revision-conflict"
      ? await leaveGap(captured, "not-visible", null)
      : { kind: "refused", code: decision.code };
  }

  async function settle(
    captured: CapturedTarget,
    answer: ReadOutcome<TargetAnswer>,
  ): Promise<RefreshResult | undefined> {
    if (!answer.ok) {
      const { partition, watermark } = captured;
      const { code, holdUntilAtMs, cause } = answer.failure;
      if (cause !== undefined)
        options.onDefect?.({ stage: "read", partition, cause });
      // A gap also answers for the newest delivery, which this read may miss.
      const latest = await storage.captureSourceTarget(captured);
      return latest.watermark === watermark
        ? await leaveGap(captured, code, holdUntilAtMs)
        : undefined;
    }
    if (answer.value.kind === "absent") return await settleAbsence(captured);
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
      if (result.kind === "refreshed" || result.kind === "absent")
        await notifyWork(options, partition);
      return result;
    } catch (error) {
      const cause = faultKind(error);
      options.onDefect?.({ stage: "refresh", partition, cause });
      return await leaveGap(target, "defect", null);
    }
  }

  function refresh(
    target: SourceTarget,
    signal?: AbortSignal,
  ): Promise<RefreshResult> {
    const key = keyOf(target);
    const running = inFlight.get(key);
    if (running !== undefined) return running;
    const started = attempt(target, signal).finally(() => inFlight.delete(key));
    inFlight.set(key, started);
    return started;
  }

  return {
    refresh,
    settle,
    async refreshPending(partition, { limit, signal }) {
      const results: RefreshPass[number][] = [];
      const due = await storage.pendingSourceRefreshes(
        partition,
        Math.min(limit, MAX_PENDING),
        nowMs(),
      );
      for (const { target } of due) {
        if (signal?.aborted) break;
        const pending = { partition, target };
        const result = await refresh(pending, signal);
        results.push({ ...pending, result });
        // The targets behind it would only meet the same spent quota.
        if (result.kind === "unread" && result.reason === "quota-wait") break;
      }
      return results;
    },
  };
}
