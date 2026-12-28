// Scope: bring stale targets up to date. Each is read again through its
// trusted reader and committed against the fence taken before the read, so an
// answer older than the newest delivery is never kept. A read that gives no
// facts leaves a coverage gap instead of silence.
import { setImmediate } from "node:timers/promises";
import { measureLoopWork, observeLoopPass } from "../adapters/loop-stalls.ts";
import {
  type CapturedTarget,
  type CoverageGapReason,
  type RecoveredHubStorage,
  repoPartition,
  type SourceTarget,
  type StorageRefusal,
} from "../storage/index.ts";
import { faultKind, reportReadFailure } from "./defect.ts";
import { type DrainStorage, notifyWork, type WorkNotice } from "./drain.ts";
import type { ReadFirst } from "./read-first.ts";
import {
  readSent,
  type ReadOutcome,
  type SourceReader,
  type TargetAnswer,
} from "./read.ts";
import type { StoragePort } from "./storage-port.ts";
import { parseTarget, targetNamespace } from "./targets.ts";

/** The writes that keep what one read found, or why it found nothing. */
type ReadWrites = StoragePort<
  | "recordTrustedRead"
  | "recordTrustedAbsence"
  | "recordCoverageGap"
  | "recordReadinessAttempt"
>;

export type RefreshStorage = StoragePort<
  | "captureSourceTarget"
  | "recordTrustedRead"
  | "recordTrustedAbsence"
  | "pendingSourceRefreshes"
  | "recordCoverageGap"
  | "recordReadinessAttempt"
> & {
  readonly openCoverageGaps?: StoragePort<"openCoverageGaps">["openCoverageGaps"];
  readonly recordRepoHoldLabels?: RecoveredHubStorage["recordRepoHoldLabels"];
  /** Keep the writes that `build` asks for as one decision for each
   * partition, each with its own outcome. */
  readonly recordReadsTogether?: <T>(build: (writes: ReadWrites) => T) => T;
} & DrainStorage;

export interface RefreshOptions extends WorkNotice {
  readonly storage: RefreshStorage;
  readonly readers: readonly SourceReader[];
  /** The most reads one refresh makes when the source keeps moving. */
  readonly maxReads?: number;
  /** Told once a read is durable, with the capture that names the deliveries
   * it made good. It answers at once and never throws, so no read and no stop
   * waits for it. */
  readonly onCovered?: (captured: CapturedTarget) => void;
}

export type RefreshResult =
  | { readonly kind: "refreshed" }
  /** The source does not have the item and the Hub keeps no row of it. */
  | { readonly kind: "absent" }
  /** No facts changed. A coverage gap names the reason, unless a newer delivery
   * overtook the read, which then is still due. */
  | {
      readonly kind: "unread";
      readonly reason: CoverageGapReason;
      readonly holdUntilAtMs: number | null;
    }
  /** The storage could not take the answer, nor a gap. */
  | { readonly kind: "refused"; readonly code: StorageRefusal };

export type ConfirmResult = RefreshResult & {
  /** False when the read was refused before a request left the Hub. */
  readonly sent?: boolean;
};

export type RefreshPass = readonly (SourceTarget & {
  readonly result: RefreshResult;
})[];

export interface SourceRefresher {
  /** Read one target again. Calls during a read share its result. */
  refresh(
    target: SourceTarget,
    signal?: AbortSignal,
    priority?: "pickup" | "repair",
  ): Promise<RefreshResult>;
  /** Capture all targets before a shared read, then settle each fenced answer. */
  refreshBatch(
    targets: readonly SourceTarget[],
    read: (
      targets: readonly SourceTarget[],
    ) => Promise<readonly ReadOutcome<TargetAnswer>[]>,
    signal?: AbortSignal,
    readPass?: string,
  ): Promise<readonly RefreshResult[]>;
  /** Account for due pulls the poll skipped after a shared refusal. */
  recordSkippedReadiness(
    captures: readonly CapturedTarget[],
    reason: CoverageGapReason,
    holdUntilAtMs: number | null,
  ): Promise<void>;
  /** Read a target once, if `captured` is still its newest evidence, and keep
   * the answer only while that holds. Undefined when it moved. */
  refreshUnmoved(
    captured: CapturedTarget,
    signal?: AbortSignal,
    priority?: "pickup" | "poll",
  ): Promise<RefreshResult | undefined>;
  /** Read a target once before an offer, and keep what the answer says of the
   * item. A read that says nothing of it keeps nothing, so no gap holds the next
   * one back: the caller spaces its tries. Undefined when it was overtaken. */
  confirm(
    target: SourceTarget,
    signal?: AbortSignal,
  ): Promise<ConfirmResult | undefined>;
  /** Commit an answer read since `captured`, or the gap it leaves. Undefined
   * when a newer delivery overtook it. */
  settle(
    captured: CapturedTarget,
    answer: ReadOutcome<TargetAnswer>,
  ): Promise<RefreshResult | undefined>;
  /** One pass over the targets whose read is due. The storage leaves out those
   * whose hold has not ended. A spent quota ends the pass for its owner's. */
  refreshPending(
    partition: string,
    options: {
      readonly limit: number;
      readonly signal?: AbortSignal;
      readonly readFirst?: ReadFirst | undefined;
    },
  ): Promise<RefreshPass>;
}

const MAX_READS = 3;
/** The storage's largest page of pending targets. */
const PENDING_PAGE = 500;
/** How many released waits one recovery batch writes before yielding. */
const RELEASE_BATCH = 50;
/** The longest a target waits before it is read again, whatever was named. */
const MAX_HOLD_MS = 3_600_000;

/** How long a target other than a pull waits when the failure names no time.
 * Another read of it would only meet the same answer. A newer delivery ends the
 * wait. */
const HOLD_MS: Partial<Record<CoverageGapReason, number>> = {
  "access-missing": MAX_HOLD_MS,
  defect: MAX_HOLD_MS,
  "incomplete-read": MAX_HOLD_MS,
  "invalid-reply": MAX_HOLD_MS,
  "key-unregistered": MAX_HOLD_MS,
  "not-visible": MAX_HOLD_MS,
  "outside-scope": MAX_HOLD_MS,
  "quota-wait": 300_000,
  "server-fault": 300_000,
};

/** The first wait of a pull request, which somebody may be waiting to merge.
 * Each failure in a row doubles it, up to the longest hold. */
const PULL_RETRY_MS = 60_000;
/** What an answer for one pull may well be another time. The other reasons
 * wait for a quota, or for somebody to change what this Hub may read. */
const PULL_RETRIES: ReadonlySet<CoverageGapReason> = new Set([
  "access-missing",
  "defect",
  "incomplete-read",
  "invalid-reply",
  "not-visible",
  "server-fault",
  "unreachable",
]);

interface PullRetry {
  readonly count: number;
  /** `unreachable` failures that followed a good answer on the same source. */
  readonly afterAnswer: number;
  /** Source answer epoch at the last `unreachable` failure, if any. */
  readonly unreachableEpoch: number | undefined;
}

interface UnreachableWait {
  readonly target: SourceTarget;
  readonly source: string;
  readonly watermark: number | undefined;
  readonly observedAtMs: number;
  readonly holdUntilAtMs: number;
  readonly readinessRequestAtMs: null | false;
  /** True once this pull failed with `unreachable` twice without a good answer
   * from its source in between. */
  readonly outageWait: boolean;
}

const isPullRetry = (target: SourceTarget, reason: CoverageGapReason) =>
  PULL_RETRIES.has(reason) && parseTarget(target)?.kind === "pull";

/** `failures` counts the failed reads of a pull before this one. */
function holdFor(
  reason: CoverageGapReason,
  named: number | null,
  nowMs: number,
  failures?: number,
): number | null {
  if (named !== null) return Math.min(named, nowMs + MAX_HOLD_MS);
  const wait =
    failures === undefined
      ? HOLD_MS[reason]
      : Math.min(MAX_HOLD_MS, PULL_RETRY_MS * 2 ** failures);
  return wait === undefined ? null : nowMs + wait;
}

const keyOf = ({ partition, target }: SourceTarget) =>
  JSON.stringify([partition, target]);

const unlessOvertaken = (result: RefreshResult) =>
  result.kind === "refused" && result.code === "stale-evidence"
    ? undefined
    : result;

/** A newer delivery left the target due, so no gap may speak for it. */
const OVERTAKEN: RefreshResult = {
  kind: "unread",
  reason: "stale-evidence",
  holdUntilAtMs: null,
};

const waitsForQuota = (reason: CoverageGapReason) =>
  reason === "quota-wait" || reason === "budget-exhausted";

/** One more read with the same credential would only meet the same spent quota. */
const isSpent = (result: RefreshResult) =>
  result.kind === "unread" && waitsForQuota(result.reason);

export function createSourceRefresher(
  options: RefreshOptions,
): SourceRefresher {
  const { storage, readers, nowMs } = options;
  const maxReads = options.maxReads ?? MAX_READS;
  const inFlight = new Map<string, Promise<RefreshResult>>();
  /** The answers of one shared read wait for the disk once, not once each. */
  const together = <T>(build: (writes: ReadWrites) => T): T =>
    storage.recordReadsTogether
      ? storage.recordReadsTogether(build)
      : build(storage);
  /** Failed reads in a row of each pull. A restart starts them anew. */
  const failures = new Map<string, PullRetry>();
  /** Pulls currently held by an `unreachable` wait recorded in this process. */
  const unreachableWaits = new Map<string, UnreachableWait>();
  /** Pull keys whose latest `unreachable` gap was written by this process. */
  const inProcessUnreachable = new Set<string>();
  /** Good answers observed from each source since startup. */
  const sourceEpoch = new Map<string, number>();
  /** When each source first answered since startup, to end pre-restart waits. */
  const firstAnswerAt = new Map<string, number>();
  /** Repo partitions whose stored pre-restart `unreachable` waits were checked. */
  const releasedAfterRestart = new Map<string, Promise<void>>();

  const cover = (captured: CapturedTarget) =>
    measureLoopWork(() => {
      const key = keyOf(captured);
      failures.delete(key);
      unreachableWaits.delete(key);
      inProcessUnreachable.delete(key);
      options.onCovered?.(captured);
    });

  async function releaseWaits(
    waits: readonly UnreachableWait[],
  ): Promise<void> {
    for (let offset = 0; offset < waits.length; offset += RELEASE_BATCH) {
      if (offset > 0) await setImmediate();
      const batch = waits.slice(offset, offset + RELEASE_BATCH);
      const recorded = await Promise.all(
        together((writes) =>
          batch.map((wait) =>
            writes.recordCoverageGap({
              ...wait.target,
              reason: "unreachable",
              holdUntilAtMs: null,
              observedAtMs: wait.observedAtMs,
              sent: false,
              readinessRequestAtMs: wait.readinessRequestAtMs,
              ...(wait.watermark === undefined
                ? {}
                : { watermark: wait.watermark }),
            }),
          ),
        ),
      );
      measureLoopWork(() => {
        for (const [index, wait] of batch.entries()) {
          const decision = recorded[index];
          if (decision && !decision.ok && decision.code !== "stale-evidence")
            options.onDefect?.({
              stage: "refresh",
              partition: wait.target.partition,
              cause: decision.code,
            });
        }
      });
    }
  }

  function releaseStoredUnreachable(
    partition: string,
    source: string,
    answeredAt: number,
  ): Promise<void> {
    if (!storage.openCoverageGaps) return Promise.resolve();
    const existing = releasedAfterRestart.get(partition);
    if (existing !== undefined) return existing;
    const run = (async () => {
      const now = nowMs();
      const gaps = await storage.openCoverageGaps?.(partition, PENDING_PAGE);
      if (!gaps || gaps.length === 0) return;
      const candidates = gaps.filter((gap) => {
        const target = { partition: gap.partition, target: gap.target };
        const key = keyOf(target);
        return (
          gap.reason === "unreachable" &&
          gap.holdUntilAtMs !== null &&
          gap.holdUntilAtMs > now &&
          gap.observedAtMs <= answeredAt &&
          parseTarget(target)?.kind === "pull" &&
          !inProcessUnreachable.has(key) &&
          !inFlight.has(key)
        );
      });
      if (candidates.length === 0) return;
      const captured = await Promise.all(
        candidates.map(async (gap) => ({
          gap,
          captured: await storage.captureSourceTarget({
            partition: gap.partition,
            target: gap.target,
          }),
        })),
      );
      // Leave targets already due (for instance after a newer delivery) untouched.
      const alreadyDue = new Set<string>();
      for (let offset = 0; ; offset += PENDING_PAGE) {
        const page = await storage.pendingSourceRefreshes(
          partition,
          PENDING_PAGE,
          now,
          offset,
        );
        for (const { target } of page) alreadyDue.add(target);
        if (page.length < PENDING_PAGE) break;
      }
      const waits: UnreachableWait[] = [];
      for (const { gap, captured: fence } of captured) {
        if (alreadyDue.has(gap.target)) continue;
        const target = { partition: gap.partition, target: gap.target };
        if (inFlight.has(keyOf(target))) continue;
        const managed = readerOf(target)?.isManaged?.(target) === true;
        waits.push({
          target,
          source,
          watermark: fence.watermark,
          observedAtMs: gap.observedAtMs,
          holdUntilAtMs: gap.holdUntilAtMs as number,
          readinessRequestAtMs: managed ? null : false,
          outageWait: true,
        });
      }
      if (waits.length > 0) await releaseWaits(waits);
    })().catch((error) => {
      releasedAfterRestart.delete(partition);
      throw error;
    });
    releasedAfterRestart.set(partition, run);
    return run;
  }

  /** End `unreachable` waits that grew during an outage once the same source
   * answers again, without resetting a single pull failing on a healthy source. */
  async function noteSourceAnswered(captured: CapturedTarget): Promise<void> {
    const source = sourceOf(captured);
    const prevEpoch = sourceEpoch.get(source) ?? 0;
    sourceEpoch.set(source, prevEpoch + 1);
    const atMs = nowMs();
    const toRelease: UnreachableWait[] = [];
    for (const [key, wait] of unreachableWaits) {
      if (wait.source !== source || !wait.outageWait) continue;
      unreachableWaits.delete(key);
      const state = failures.get(key);
      if (state) {
        if (state.afterAnswer > 0)
          failures.set(key, {
            count: state.afterAnswer,
            afterAnswer: state.afterAnswer,
            unreachableEpoch: undefined,
          });
        else failures.delete(key);
      }
      if (wait.holdUntilAtMs > atMs) toRelease.push(wait);
    }
    if (prevEpoch === 0 && storage.openCoverageGaps)
      firstAnswerAt.set(source, atMs);
    if (toRelease.length > 0) await releaseWaits(toRelease);
    if (prevEpoch === 0 && storage.openCoverageGaps) {
      const partition = repoPartitionOf(captured);
      if (partition) await releaseStoredUnreachable(partition, source, atMs);
    }
  }

  /** Leave the gap of a read. One that names the fence it was captured at is
   * refused as `stale-evidence` once a newer delivery has moved it, because the
   * gap would hold that delivery back too. */
  async function leaveGap(
    item: SourceTarget | CapturedTarget,
    reason: CoverageGapReason,
    named: number | null,
    sent: boolean,
    readinessRequestAtMs?: number | null | false,
    writes: ReadWrites = storage,
  ): Promise<RefreshResult> {
    const { partition, target } = item;
    const observedAtMs = nowMs();
    const key = keyOf(item);
    const prior = failures.get(key);
    const failed = isPullRetry(item, reason) ? (prior?.count ?? 0) : undefined;
    const holdUntilAtMs = holdFor(reason, named, observedAtMs, failed);
    const decision = await writes.recordCoverageGap({
      partition,
      target,
      reason,
      holdUntilAtMs,
      observedAtMs,
      sent,
      ...(readinessRequestAtMs === undefined ? {} : { readinessRequestAtMs }),
      ...("watermark" in item ? { watermark: item.watermark } : {}),
    });
    if (!decision.ok) return { kind: "refused", code: decision.code };
    if (failed !== undefined) {
      if (reason === "unreachable" && named === null) {
        const source = sourceOf(item);
        const epoch = sourceEpoch.get(source) ?? 0;
        const sameEpoch = prior?.unreachableEpoch === epoch;
        const afterAnswer = sameEpoch
          ? prior.afterAnswer
          : (prior?.afterAnswer ?? 0) + (epoch > 0 ? 1 : 0);
        failures.set(key, {
          count: failed + 1,
          afterAnswer,
          unreachableEpoch: epoch,
        });
        inProcessUnreachable.add(key);
        if (holdUntilAtMs !== null)
          unreachableWaits.set(key, {
            target: { partition, target },
            source,
            watermark: "watermark" in item ? item.watermark : undefined,
            observedAtMs,
            holdUntilAtMs,
            readinessRequestAtMs: readinessRequestAtMs === false ? false : null,
            outageWait: sameEpoch,
          });
      } else {
        failures.set(key, {
          count: failed + 1,
          afterAnswer: prior?.afterAnswer ?? 0,
          unreachableEpoch: undefined,
        });
        unreachableWaits.delete(key);
      }
    } else {
      unreachableWaits.delete(key);
    }
    return { kind: "unread", reason, holdUntilAtMs };
  }

  /** An item without a row is settled by its absence. Only a completed scan may
   * remove a row, so absence is a gap where one is kept. */
  async function settleAbsence(
    captured: CapturedTarget,
    readinessRequestAtMs?: number | null | false,
    writes: ReadWrites = storage,
  ): Promise<RefreshResult | undefined> {
    const decision = await writes.recordTrustedAbsence({
      captured,
      verifiedAtMs: nowMs(),
    });
    if (decision.ok) {
      cover(captured);
      await noteSourceAnswered(captured);
      return { kind: "absent" };
    }
    if (decision.code === "stale-evidence") return undefined;
    return decision.code === "revision-conflict"
      ? unlessOvertaken(
          await leaveGap(
            captured,
            "not-visible",
            null,
            true,
            readinessRequestAtMs,
          ),
        )
      : { kind: "refused", code: decision.code };
  }

  async function keepHoldLabels(
    found: Extract<TargetAnswer, { readonly kind: "found" }>,
  ): Promise<void> {
    const holds = found.repoHoldLabels;
    if (holds)
      await storage.recordRepoHoldLabels?.(
        holds.repositoryId,
        holds.holdLabels,
        holds.observedAtMs,
      );
  }

  /** `writes` takes the first write only. What follows from its outcome is
   * decided alone. */
  async function settle(
    captured: CapturedTarget,
    answer: ReadOutcome<TargetAnswer>,
    writes: ReadWrites = storage,
  ): Promise<RefreshResult | undefined> {
    const { readinessRequestAtMs } = answer;
    if (!answer.ok) {
      const { partition, target } = captured;
      const { code, holdUntilAtMs } = answer.failure;
      reportReadFailure(options.onDefect, partition, target, answer.failure);
      return unlessOvertaken(
        await leaveGap(
          captured,
          code,
          holdUntilAtMs,
          readSent(answer.failure),
          readinessRequestAtMs,
          writes,
        ),
      );
    }
    if (answer.value.kind === "absent")
      return await settleAbsence(captured, readinessRequestAtMs, writes);
    const {
      kind: _kind,
      repoHoldLabels: _repoHoldLabels,
      ...facts
    } = answer.value;
    const decision = await writes.recordTrustedRead({
      ...facts,
      captured,
      ...(readinessRequestAtMs === undefined || readinessRequestAtMs === false
        ? {}
        : { readinessRequestAtMs }),
    });
    if (decision.ok) {
      cover(captured);
      await keepHoldLabels(answer.value);
      await noteSourceAnswered(captured);
      return { kind: "refreshed" };
    }
    return decision.code === "stale-evidence"
      ? undefined
      : { kind: "refused", code: decision.code };
  }

  const readerOf = (target: SourceTarget) =>
    readers.find((candidate) =>
      candidate.subjectOf(target.partition, targetNamespace(target)),
    );

  const subjectOf = (target: SourceTarget) =>
    readerOf(target)?.subjectOf(target.partition, targetNamespace(target));

  /** Whose credential reads a target. The owners of one forge share a tracker
   * partition, and each has a quota of its own. */
  function quotaOf(target: SourceTarget): string {
    const subject = subjectOf(target);
    return subject?.kind === "repository" ? subject.repoId : target.partition;
  }

  /** Which source a target asks. Repositories of one owner share a credential
   * and breaker, and their issues in the forge's tracker partition share it too. */
  function sourceOf(target: SourceTarget): string {
    const subject = subjectOf(target);
    return subject?.kind === "repository"
      ? `${subject.forgeId}:${subject.ownerId}`
      : target.partition;
  }

  function sourceOfPartition(partition: string): string {
    for (const candidate of readers) {
      const subject = candidate.subjectOf(partition, null);
      if (subject?.kind === "repository")
        return `${subject.forgeId}:${subject.ownerId}`;
    }
    return partition;
  }

  function repoPartitionOf(target: SourceTarget): string | undefined {
    if (target.partition.startsWith("repo:")) return target.partition;
    const subject = subjectOf(target);
    return subject?.kind === "repository"
      ? repoPartition(subject.forgeId, subject.repoId)
      : undefined;
  }

  /** Read until an answer holds. A comparison that moved between two pages and
   * a delivery that landed during the read both ask for another read. */
  async function readAndSettle(
    target: SourceTarget,
    signal: AbortSignal | undefined,
    began: (captured: CapturedTarget) => void,
    priority?: "pickup" | "repair",
    readPass?: string,
  ): Promise<RefreshResult> {
    const reader = readerOf(target);
    if (!reader) {
      return await leaveGap(target, "outside-scope", null, false);
    }
    let moved: CoverageGapReason = "stale-evidence";
    let readAt: SourceTarget | CapturedTarget = target;
    let lastRequest: ReadOutcome<TargetAnswer>["readinessRequestAtMs"];
    for (let reads = 0; reads < maxReads; reads += 1) {
      const { partition } = target;
      const captured = await storage.captureSourceTarget({
        partition,
        target: target.target,
      });
      began(captured);
      const answer = await (readPass
        ? observeLoopPass(readPass, () => reader.read(target, signal, priority))
        : reader.read(target, signal, priority));
      lastRequest = answer.readinessRequestAtMs;
      if (!answer.ok && answer.failure.code === "source-moved") {
        moved = "source-moved";
        // An older judgment cannot survive a comparison known to have moved,
        // even while another governed read is in flight.
        if (answer.failure.retireReadiness)
          await leaveGap(
            captured,
            moved,
            null,
            readSent(answer.failure),
            lastRequest,
          );
        readAt = captured;
        continue;
      }
      const result = await measureLoopWork(() => settle(captured, answer));
      if (result) return result;
      moved = "stale-evidence";
      readAt = target;
    }
    return (
      unlessOvertaken(
        await leaveGap(readAt, moved, null, false, lastRequest),
      ) ?? OVERTAKEN
    );
  }

  /** Read once, for as long as `captured` is the newest evidence. */
  async function readUnmoved(
    captured: CapturedTarget,
    signal: AbortSignal | undefined,
    priority?: "pickup" | "poll",
  ): Promise<RefreshResult | undefined> {
    const reader = readerOf(captured);
    if (!reader) {
      return await leaveGap(captured, "outside-scope", null, false);
    }
    const { partition, target } = captured;
    const now = await storage.captureSourceTarget({ partition, target });
    return now.watermark === captured.watermark
      ? await settle(
          now.trackerRevision === undefined ? captured : now,
          await reader.read({ partition, target }, signal, priority),
        )
      : undefined;
  }

  async function readToConfirm(
    { partition, target }: SourceTarget,
    signal: AbortSignal | undefined,
    began: (captured: CapturedTarget) => void,
  ): Promise<ConfirmResult | undefined> {
    const reader = readerOf({ partition, target });
    if (!reader) return undefined;
    const captured = await storage.captureSourceTarget({ partition, target });
    began(captured);
    const answer = await reader.read({ partition, target }, signal, "offer");
    if (answer.ok || answer.failure.code === "not-visible")
      return await settle(captured, answer);
    const { code: reason, holdUntilAtMs } = answer.failure;
    reportReadFailure(options.onDefect, partition, target, answer.failure);
    return {
      kind: "unread",
      reason,
      holdUntilAtMs,
      sent: readSent(answer.failure),
    };
  }

  /** Run one read, tell the work partition of its facts, and leave a gap where
   * it fails. */
  async function attempt<Result extends RefreshResult | undefined>(
    target: SourceTarget | CapturedTarget,
    run: (began: (captured: CapturedTarget) => void) => Promise<Result>,
  ): Promise<Result | RefreshResult> {
    const { partition } = target;
    let failing = target;
    try {
      const result = await run((captured) => {
        failing = captured;
      });
      if (result?.kind === "refreshed" || result?.kind === "absent")
        await notifyWork(options, partition);
      return result;
    } catch (error) {
      const cause = faultKind(error);
      options.onDefect?.({ stage: "refresh", partition, cause });
      return (
        unlessOvertaken(await leaveGap(failing, "defect", null, false)) ??
        OVERTAKEN
      );
    }
  }

  function share(
    target: SourceTarget,
    run: Parameters<typeof attempt<RefreshResult>>[1],
    priority?: "pickup" | "repair",
  ): Promise<RefreshResult> {
    const key = priority ? `${keyOf(target)} ${priority}` : keyOf(target);
    const running = inFlight.get(key);
    if (running !== undefined) return running;
    const started = attempt(target, run).finally(() => inFlight.delete(key));
    inFlight.set(key, started);
    return started;
  }

  function refresh(
    target: SourceTarget,
    signal?: AbortSignal,
    priority?: "pickup" | "repair",
  ) {
    return share(
      target,
      (began) => readAndSettle(target, signal, began, priority),
      priority,
    );
  }

  async function settleBackground(
    captured: CapturedTarget,
    answer: ReadOutcome<TargetAnswer>,
    beganAtMs: number,
    writes: ReadWrites = storage,
  ): Promise<RefreshResult | undefined> {
    if (answer.ok || !waitsForQuota(answer.failure.code))
      return settle(captured, answer, writes);
    // The poll takes this hold, but a delivery can still use the reserve.
    const { code: reason } = answer.failure;
    const holdUntilAtMs = holdFor(
      reason,
      answer.failure.holdUntilAtMs,
      nowMs(),
    );
    const recorded = await writes.recordReadinessAttempt({
      ...captured,
      atMs: beganAtMs,
      sent: readSent(answer.failure),
      holdUntilAtMs,
      ...(typeof answer.readinessRequestAtMs === "number"
        ? { askedAtMs: answer.readinessRequestAtMs }
        : {}),
    });
    // The refusal still holds the poll when this pull's evidence has moved.
    if (!recorded.ok && recorded.code !== "stale-evidence")
      return { kind: "refused", code: recorded.code };
    return {
      kind: "unread",
      reason,
      holdUntilAtMs,
    };
  }

  async function refreshBatch(
    targets: readonly SourceTarget[],
    read: Parameters<SourceRefresher["refreshBatch"]>[1],
    signal?: AbortSignal,
    readPass?: string,
  ) {
    const idle = targets.filter((target) => !inFlight.has(keyOf(target)));
    if (idle.length === 0) return [];
    const captured = Promise.all(
      idle.map((target) => storage.captureSourceTarget(target)),
    );
    const answers = captured.then(async () => {
      const atMs = nowMs();
      return { atMs, outcomes: await read(idle) };
    });
    // When capture itself fails, no attempt reaches the shared read.
    void answers.catch(() => undefined);
    // Each answer's first write goes into one decision for the whole batch.
    // A target named twice shares the first one's attempt.
    const keys = idle.map(keyOf);
    const settled = Promise.all([captured, answers]).then(
      ([known, { atMs, outcomes }]) =>
        measureLoopWork(() =>
          together((writes) =>
            keys.map((key, index) => {
              const capture = known[index];
              const answer = outcomes[index];
              return capture && answer && keys.indexOf(key) === index
                ? settleBackground(capture, answer, atMs, writes)
                : undefined;
            }),
          ),
        ),
    );
    void settled.catch(() => undefined);
    return Promise.all(
      idle.map((target, index) =>
        share(target, async (began) => {
          const known = (await captured)[index];
          if (!known) return OVERTAKEN;
          began(known);
          const first = (await settled)[index];
          if (!first) return OVERTAKEN;
          const result = await first;
          if (signal?.aborted) return result ?? OVERTAKEN;
          if (!result)
            return readAndSettle(
              target,
              signal,
              began,
              laneOf(target).priority,
              readPass,
            );
          if (result.kind === "unread" && result.reason === "source-moved")
            return readAndSettle(target, signal, began, undefined, readPass);
          return result;
        }),
      ),
    );
  }

  /** A managed target uses the reserve, so another one's spent share says
   * nothing about it. */
  function laneOf(pending: SourceTarget) {
    const priority = readerOf(pending)?.isManaged?.(pending)
      ? ("repair" as const)
      : undefined;
    return {
      priority,
      quota: `${quotaOf(pending)}:${priority ?? "background"}`,
    };
  }

  /** Let what waits for its first full read go before the pulls of one pass.
   * Answers whether a target is not to be read now: it was among them, or it
   * is a pull and others still wait. The rest of the pass goes on, and the
   * next one takes the next turn. */
  function yieldingTo({
    readFirst,
    signal,
  }: Parameters<SourceRefresher["refreshPending"]>[1]) {
    const done = new Set<string>();
    let waits = false;
    return async (pending: SourceTarget): Promise<boolean> => {
      if (!readFirst || parseTarget(pending)?.kind !== "pull") return false;
      if (!waits && !done.has(pending.target)) {
        const { read, more } = await readFirst(pending.partition, signal);
        for (const target of read) done.add(target);
        waits = more;
      }
      return waits || done.has(pending.target);
    };
  }

  return {
    refresh,
    refreshBatch,
    async recordSkippedReadiness(captures, reason, holdUntilAtMs) {
      if (!waitsForQuota(reason) && reason !== "breaker-open") return;
      const atMs = nowMs();
      const recorded = await Promise.all(
        together((writes) =>
          captures.map((captured) =>
            writes.recordReadinessAttempt({
              ...captured,
              atMs,
              sent: false,
              holdUntilAtMs,
            }),
          ),
        ),
      );
      measureLoopWork(() => {
        for (const [index, { partition }] of captures.entries()) {
          const decision = recorded[index];
          if (decision && !decision.ok && decision.code !== "stale-evidence")
            options.onDefect?.({
              stage: "refresh",
              partition,
              cause: decision.code,
            });
        }
      });
    },
    refreshUnmoved: (captured, signal, priority) =>
      attempt(captured, () => readUnmoved(captured, signal, priority)),
    confirm: (target, signal) =>
      attempt(target, (began) => readToConfirm(target, signal, began)),
    settle,
    async refreshPending(partition, pass) {
      const { limit, signal } = pass;
      const results: RefreshPass[number][] = [];
      const spent = new Set<string>();
      const yields = yieldingTo(pass);
      if (partition.startsWith("repo:") && storage.openCoverageGaps) {
        const source = sourceOfPartition(partition);
        const answeredAt = firstAnswerAt.get(source);
        if (answeredAt !== undefined)
          await releaseStoredUnreachable(partition, source, answeredAt);
      }
      // Collect the whole due set before reading any target, so a read that
      // records an attempt or a gap does not shift a later page under us.
      const now = nowMs();
      const targets: string[] = [];
      for (let offset = 0; !signal?.aborted; offset += PENDING_PAGE) {
        const page = await storage.pendingSourceRefreshes(
          partition,
          PENDING_PAGE,
          now,
          offset,
        );
        for (const { target } of page) targets.push(target);
        if (page.length < PENDING_PAGE) break;
      }
      // Read repairs and pickups before background work, wherever they sit in
      // the storage order.
      const ready = targets
        .map((target) => ({ target, ...laneOf({ partition, target }) }))
        .sort(
          (a, b) => Number(Boolean(b.priority)) - Number(Boolean(a.priority)),
        );
      for (const { target, priority, quota } of ready) {
        if (signal?.aborted || results.length === limit) break;
        // It would only meet the same spent quota as the one before it.
        if (spent.has(quota)) continue;
        const pending = { partition, target };
        if (await yields(pending)) continue;
        const result = await refresh(pending, signal, priority);
        results.push({ ...pending, result });
        if (isSpent(result)) spent.add(quota);
      }
      return results;
    },
  };
}
