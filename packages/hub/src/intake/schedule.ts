// Scope: what keeps the intake of a running Hub moving. One loop binds the
// sources and lets held dependencies recover. Each partition has a loop of its
// own that finishes notices and reads what deliveries left stale, and each scan
// has one too, so a busy source holds up no other. No loop runs a pass beside
// itself, and a stop ends them all between two steps.
import type { HubClock } from "../core/clock.ts";
import type { ConfiguredSource, ScanTarget } from "./bound-scope.ts";
import { faultKind, type OnDefect } from "./defect.ts";
import { notifyWork, type WorkNotice } from "./drain.ts";
import type { ScanRequest, ScanResult } from "./inventory-scan.ts";
import type { SourceRefresher } from "./refresh.ts";
import type { SourceScope } from "./scope.ts";
import { subjectPartition } from "./targets.ts";

export interface ScheduleOptions extends WorkNotice {
  readonly clock: HubClock;
  readonly sources: readonly ConfiguredSource[];
  readonly scope: SourceScope;
  readonly refresher: SourceRefresher;
  readonly scanner: { scan(request: ScanRequest): Promise<ScanResult> };
  /** Let each held dependency try its recovery check, if that is due. */
  readonly recover: (signal: AbortSignal) => Promise<void>;
  readonly onDefect: OnDefect;
}

export interface SourceSchedule extends AsyncDisposable {
  /** A delivery was recorded: read what is stale soon. */
  wake(): void;
}

/** Deliveries for one item within this time lead to one more read of it. */
const COLLAPSE_MS = 10_000;
/** The longest a hold that has ended waits for the next pass. */
const IDLE_MS = 30_000;
const PASS_READS = 100;
const SCAN_MS = 3_600_000;
/** When a source that could not be bound or scanned is asked again. */
const RETRY_MS = 300_000;

/** A wait that `wake` ends early. One that comes before the wait counts. */
function wakeable(clock: HubClock) {
  let woken = Promise.withResolvers<void>();
  return {
    wake: () => woken.resolve(),
    async wait(ms: number, signal: AbortSignal): Promise<void> {
      const ended = new AbortController();
      const { promise } = woken;
      await Promise.race([
        promise,
        clock.sleep(ms, AbortSignal.any([signal, ended.signal])),
      ]);
      ended.abort();
      woken = Promise.withResolvers<void>();
    },
  };
}

type Alarm = ReturnType<typeof wakeable>;

export function startSourceSchedule(options: ScheduleOptions): SourceSchedule {
  const { clock, sources, scope, refresher, scanner, onDefect } = options;
  const stopping = new AbortController();
  const { signal } = stopping;
  const alarms = new Map(
    sources.flatMap(({ scans }) =>
      scans.map(({ partition }) => [partition, wakeable(clock)]),
    ),
  );
  /** The sources no check has found served yet, with their next check. */
  const unbound = new Map(sources.map((source) => [source, 0]));
  /** The partitions that have their refresh loop. */
  const read = new Set<string>();
  /** Settled for a source once it has been checked for the first time. */
  const checked = new Map(
    sources.map((source) => [source, Promise.withResolvers<void>()]),
  );

  /** Run one step. A fault in it is reported and ends nothing else. */
  async function step(partition: string, run: () => Promise<unknown>) {
    try {
      await run();
    } catch (error) {
      onDefect({ stage: "refresh", partition, cause: faultKind(error) });
    }
  }

  /** Give each newly bound source its partitions before its first event. */
  async function bind(): Promise<void> {
    for (const [source, dueAtMs] of unbound) {
      if (signal.aborted) return;
      if (clock.monotonicMs() < dueAtMs) continue;
      unbound.set(source, clock.monotonicMs() + RETRY_MS);
      const partition = subjectPartition(source.subject);
      await step(partition, async () => {
        const answer = await scope.check(source.subject);
        if (answer.kind === "served") unbound.delete(source);
        else
          onDefect({
            stage: "scope",
            partition,
            cause: answer.kind === "outside" ? "not-bound" : answer.cause,
          });
      });
      checked.get(source)?.resolve();
    }
  }

  async function bindLoop(): Promise<void> {
    while (!signal.aborted) {
      await bind();
      await clock.sleep(IDLE_MS, signal);
    }
    // A stop can come before the first check of a source.
    for (const { resolve } of checked.values()) resolve();
  }

  async function recoverLoop(): Promise<void> {
    while (!signal.aborted) {
      await step("work", () => options.recover(signal));
      await clock.sleep(IDLE_MS, signal);
    }
  }

  async function refreshOnce(partition: string): Promise<void> {
    await notifyWork(options, partition, signal);
    const pass = await refresher.refreshPending(partition, {
      limit: PASS_READS,
      signal,
    });
    for (const { result } of pass)
      if (result.kind === "refused")
        onDefect({ stage: "refresh", partition, cause: result.code });
  }

  async function refreshLoop(partition: string, alarm: Alarm): Promise<void> {
    while (!signal.aborted) {
      const startedAtMs = clock.monotonicMs();
      await step(partition, () => refreshOnce(partition));
      await alarm.wait(IDLE_MS, signal);
      const early = COLLAPSE_MS - (clock.monotonicMs() - startedAtMs);
      if (early > 0) await clock.sleep(early, signal);
    }
  }

  /** Scan once. Answers how long after its start the next scan is due. */
  async function scanOnce({ partition, scope }: ScanTarget): Promise<number> {
    let wait = RETRY_MS;
    await step(partition, async () => {
      const result = await scanner.scan({ partition, scope, signal });
      if (result.kind === "completed") wait = SCAN_MS;
      else if (result.kind === "refused")
        onDefect({ stage: "refresh", partition, cause: result.code });
      else if (result.holdUntilAtMs !== undefined)
        wait = Math.min(
          SCAN_MS,
          Math.max(RETRY_MS, result.holdUntilAtMs - options.nowMs()),
        );
    });
    return wait;
  }

  async function scanLoop(
    source: ConfiguredSource,
    target: ScanTarget,
  ): Promise<void> {
    while (!signal.aborted) {
      const startedAtMs = clock.monotonicMs();
      // A source without its partitions has nothing to scan into.
      const wait = unbound.has(source) ? IDLE_MS : await scanOnce(target);
      const left = wait - (clock.monotonicMs() - startedAtMs);
      await clock.sleep(Math.max(0, left), signal);
    }
  }

  /** The loops of one source need its partitions, so its check comes first. */
  async function sourceLoops(source: ConfiguredSource): Promise<void> {
    await checked.get(source)?.promise;
    await Promise.all(
      source.scans.flatMap((target) => {
        const { partition } = target;
        // Sources on one tracker share a partition, which one loop serves.
        const alarm = read.has(partition) ? undefined : alarms.get(partition);
        read.add(partition);
        return [
          scanLoop(source, target),
          ...(alarm === undefined ? [] : [refreshLoop(partition, alarm)]),
        ];
      }),
    );
  }

  async function run(): Promise<void> {
    await Promise.all([bindLoop(), recoverLoop(), ...sources.map(sourceLoops)]);
  }

  const running = run();
  return {
    wake() {
      for (const alarm of alarms.values()) alarm.wake();
    },
    async [Symbol.asyncDispose]() {
      stopping.abort();
      await running;
    },
  };
}
