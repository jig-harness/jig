// Scope: per-pull retry counts and `unreachable` wait recovery. Growing waits
// formed during a general outage end once another request to the same source
// answers, including after a Hub restart, while a single pull failing on a
// healthy source keeps its growing wait.
import { setImmediate } from "node:timers/promises";
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import type {
  CapturedTarget,
  CoverageGap,
  CoverageGapReason,
  SourceTarget,
} from "../storage/index.ts";
import type { OnDefect } from "./defect.ts";
import type { StoragePort } from "./storage-port.ts";
import { parseTarget } from "./targets.ts";

/** How many released waits one recovery batch writes before yielding. */
const RELEASE_BATCH = 50;
/** The storage page size used when scanning pending targets or open gaps. */
const PAGE_LIMIT = 500;

type GapWrite = StoragePort<"recordCoverageGap">;

type RecoveryStorage = StoragePort<
  "captureSourceTarget" | "pendingSourceRefreshes" | "recordCoverageGap"
> & {
  readonly openCoverageGaps?: StoragePort<"openCoverageGaps">["openCoverageGaps"];
};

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

export interface PullRetryTrackerOptions {
  readonly storage: RecoveryStorage;
  readonly nowMs: () => number;
  readonly keyOf: (target: SourceTarget) => string;
  readonly sourceOf: (target: SourceTarget) => string;
  readonly sourceOfPartition: (partition: string) => string;
  readonly repoPartitionOf: (target: SourceTarget) => string | undefined;
  readonly isManaged: (target: SourceTarget) => boolean;
  readonly isInFlight: (key: string) => boolean;
  readonly together: <T>(build: (writes: GapWrite) => T) => T;
  readonly onDefect?: OnDefect | undefined;
}

export interface RecordedGapOutcome {
  readonly item: SourceTarget | CapturedTarget;
  readonly reason: CoverageGapReason;
  readonly named: number | null;
  readonly observedAtMs: number;
  readonly holdUntilAtMs: number | null;
  readonly readinessRequestAtMs: number | null | false | undefined;
  readonly failed: number | undefined;
}

function buildUnreachableWait(
  input: RecordedGapOutcome,
  source: string,
  holdUntilAtMs: number,
  outageWait: boolean,
): UnreachableWait {
  const { item, observedAtMs, readinessRequestAtMs } = input;
  return {
    target: { partition: item.partition, target: item.target },
    source,
    watermark: "watermark" in item ? item.watermark : undefined,
    observedAtMs,
    holdUntilAtMs,
    readinessRequestAtMs: readinessRequestAtMs === false ? false : null,
    outageWait,
  };
}

function nextUnreachableRetry(
  prior: PullRetry | undefined,
  failed: number,
  epoch: number,
): { readonly retry: PullRetry; readonly outageWait: boolean } {
  const sameEpoch = prior?.unreachableEpoch === epoch;
  const step = epoch > 0 ? 1 : 0;
  const afterAnswer = sameEpoch
    ? prior.afterAnswer
    : (prior?.afterAnswer ?? 0) + step;
  return {
    retry: { count: failed + 1, afterAnswer, unreachableEpoch: epoch },
    outageWait: sameEpoch,
  };
}

function resetOutageFailure(failures: Map<string, PullRetry>, key: string) {
  const state = failures.get(key);
  if (!state) return;
  if (state.afterAnswer > 0)
    failures.set(key, {
      count: state.afterAnswer,
      afterAnswer: state.afterAnswer,
      unreachableEpoch: undefined,
    });
  else failures.delete(key);
}

function takeOutageWaits(
  waits: Map<string, UnreachableWait>,
  failures: Map<string, PullRetry>,
  source: string,
  atMs: number,
): UnreachableWait[] {
  const due: UnreachableWait[] = [];
  for (const [key, wait] of waits) {
    if (wait.source !== source || !wait.outageWait) continue;
    waits.delete(key);
    resetOutageFailure(failures, key);
    if (wait.holdUntilAtMs > atMs) due.push(wait);
  }
  return due;
}

function isPreRestartGap(
  gap: CoverageGap,
  now: number,
  answeredAt: number,
  skip: ReadonlySet<string>,
  keyOf: (target: SourceTarget) => string,
  isInFlight: (key: string) => boolean,
): boolean {
  if (gap.reason !== "unreachable" || gap.holdUntilAtMs === null) return false;
  if (gap.holdUntilAtMs <= now || gap.observedAtMs > answeredAt) return false;
  const target = { partition: gap.partition, target: gap.target };
  const key = keyOf(target);
  return (
    parseTarget(target)?.kind === "pull" && !skip.has(key) && !isInFlight(key)
  );
}

async function dueTargetSet(
  storage: Pick<RecoveryStorage, "pendingSourceRefreshes">,
  partition: string,
  now: number,
): Promise<Set<string>> {
  const due = new Set<string>();
  for (let offset = 0; ; offset += PAGE_LIMIT) {
    const page = await storage.pendingSourceRefreshes(
      partition,
      PAGE_LIMIT,
      now,
      offset,
    );
    for (const { target } of page) due.add(target);
    if (page.length < PAGE_LIMIT) return due;
  }
}

async function releaseWaitBatch(
  batch: readonly UnreachableWait[],
  together: <T>(build: (writes: GapWrite) => T) => T,
  onDefect?: OnDefect,
): Promise<void> {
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
        onDefect?.({
          stage: "refresh",
          partition: wait.target.partition,
          cause: decision.code,
        });
    }
  });
}

async function releaseWaits(
  waits: readonly UnreachableWait[],
  together: <T>(build: (writes: GapWrite) => T) => T,
  onDefect?: OnDefect,
): Promise<void> {
  for (let offset = 0; offset < waits.length; offset += RELEASE_BATCH) {
    if (offset > 0) await setImmediate();
    await releaseWaitBatch(
      waits.slice(offset, offset + RELEASE_BATCH),
      together,
      onDefect,
    );
  }
}

export function createPullRetryTracker(options: PullRetryTrackerOptions) {
  const { storage, nowMs, keyOf, together } = options;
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

  async function collectStoredWaits(
    partition: string,
    source: string,
    answeredAt: number,
  ): Promise<UnreachableWait[]> {
    const now = nowMs();
    const gaps = await storage.openCoverageGaps?.(partition, PAGE_LIMIT);
    if (!gaps || gaps.length === 0) return [];
    const candidates = gaps.filter((gap) =>
      isPreRestartGap(
        gap,
        now,
        answeredAt,
        inProcessUnreachable,
        keyOf,
        options.isInFlight,
      ),
    );
    if (candidates.length === 0) return [];
    const captured = await Promise.all(
      candidates.map(async (gap) => ({
        gap,
        fence: await storage.captureSourceTarget({
          partition: gap.partition,
          target: gap.target,
        }),
      })),
    );
    const alreadyDue = await dueTargetSet(storage, partition, now);
    const waits: UnreachableWait[] = [];
    for (const { gap, fence } of captured) {
      const target = { partition: gap.partition, target: gap.target };
      if (alreadyDue.has(gap.target) || options.isInFlight(keyOf(target)))
        continue;
      waits.push({
        target,
        source,
        watermark: fence.watermark,
        observedAtMs: gap.observedAtMs,
        holdUntilAtMs: gap.holdUntilAtMs as number,
        readinessRequestAtMs: options.isManaged(target) ? null : false,
        outageWait: true,
      });
    }
    return waits;
  }

  function releaseStoredUnreachable(
    partition: string,
    source: string,
    answeredAt: number,
  ): Promise<void> {
    if (!storage.openCoverageGaps) return Promise.resolve();
    const existing = releasedAfterRestart.get(partition);
    if (existing !== undefined) return existing;
    const run = collectStoredWaits(partition, source, answeredAt)
      .then((waits) =>
        waits.length > 0
          ? releaseWaits(waits, together, options.onDefect)
          : undefined,
      )
      .catch((error) => {
        releasedAfterRestart.delete(partition);
        throw error;
      });
    releasedAfterRestart.set(partition, run);
    return run;
  }

  return {
    failureCount(target: SourceTarget): number {
      return failures.get(keyOf(target))?.count ?? 0;
    },

    clear(target: SourceTarget): void {
      const key = keyOf(target);
      failures.delete(key);
      unreachableWaits.delete(key);
      inProcessUnreachable.delete(key);
    },

    recordGap(input: RecordedGapOutcome): void {
      const { item, reason, named, holdUntilAtMs, failed } = input;
      const key = keyOf(item);
      const prior = failures.get(key);
      if (failed === undefined) {
        unreachableWaits.delete(key);
        return;
      }
      if (reason !== "unreachable" || named !== null) {
        failures.set(key, {
          count: failed + 1,
          afterAnswer: prior?.afterAnswer ?? 0,
          unreachableEpoch: undefined,
        });
        unreachableWaits.delete(key);
        return;
      }
      const source = options.sourceOf(item);
      const { retry, outageWait } = nextUnreachableRetry(
        prior,
        failed,
        sourceEpoch.get(source) ?? 0,
      );
      failures.set(key, retry);
      inProcessUnreachable.add(key);
      if (holdUntilAtMs !== null)
        unreachableWaits.set(
          key,
          buildUnreachableWait(input, source, holdUntilAtMs, outageWait),
        );
    },

    async noteAnswered(captured: CapturedTarget): Promise<void> {
      const source = options.sourceOf(captured);
      const prevEpoch = sourceEpoch.get(source) ?? 0;
      sourceEpoch.set(source, prevEpoch + 1);
      const atMs = nowMs();
      const toRelease = takeOutageWaits(
        unreachableWaits,
        failures,
        source,
        atMs,
      );
      const first = prevEpoch === 0 && storage.openCoverageGaps !== undefined;
      if (first) firstAnswerAt.set(source, atMs);
      if (toRelease.length > 0)
        await releaseWaits(toRelease, together, options.onDefect);
      if (!first) return;
      const partition = options.repoPartitionOf(captured);
      if (partition) await releaseStoredUnreachable(partition, source, atMs);
    },

    async releasePartition(partition: string): Promise<void> {
      if (!partition.startsWith("repo:") || !storage.openCoverageGaps) return;
      const source = options.sourceOfPartition(partition);
      const answeredAt = firstAnswerAt.get(source);
      if (answeredAt !== undefined)
        await releaseStoredUnreachable(partition, source, answeredAt);
    },
  };
}
