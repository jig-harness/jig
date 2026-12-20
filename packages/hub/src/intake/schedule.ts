// Scope: what keeps the intake of a running Hub moving. One loop binds the
// sources, finishes notices and reads what deliveries left stale; a second
// one scans each source in full. Neither runs a pass beside itself, and a
// stop ends both between two steps.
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

export function startSourceSchedule(options: ScheduleOptions): SourceSchedule {
  const { clock, sources, scope, refresher, scanner, onDefect } = options;
  const stopping = new AbortController();
  const { signal } = stopping;
  const alarm = wakeable(clock);
  const partitions = [
    ...new Set(
      sources.flatMap(({ scans }) => scans.map(({ partition }) => partition)),
    ),
  ];
  /** The sources no check has found served yet, with their next check. */
  const unbound = new Map(sources.map((source) => [source, 0]));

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
    }
  }

  async function refreshLoop(): Promise<void> {
    while (!signal.aborted) {
      const startedAtMs = clock.monotonicMs();
      await bind();
      await step("work", () => options.recover(signal));
      for (const partition of partitions) {
        if (signal.aborted) return;
        await step(partition, async () => {
          await notifyWork(options, partition, signal);
          const pass = await refresher.refreshPending(partition, {
            limit: PASS_READS,
            signal,
          });
          for (const { result } of pass)
            if (result.kind === "refused")
              onDefect({ stage: "refresh", partition, cause: result.code });
        });
      }
      await alarm.wait(IDLE_MS, signal);
      const early = COLLAPSE_MS - (clock.monotonicMs() - startedAtMs);
      if (early > 0) await clock.sleep(early, signal);
    }
  }

  async function scanOnce(target: ScanTarget): Promise<number> {
    let wait = RETRY_MS;
    await step(target.partition, async () => {
      const result = await scanner.scan({ ...target, signal });
      if (result.kind === "completed") wait = SCAN_MS;
      else if (result.kind === "refused")
        onDefect({
          stage: "refresh",
          partition: target.partition,
          cause: result.code,
        });
    });
    return wait;
  }

  async function scanLoop(): Promise<void> {
    const due = new Map(
      sources.flatMap((source) =>
        source.scans.map((scan) => [scan, { source, atMs: 0 }]),
      ),
    );
    while (!signal.aborted) {
      for (const [scan, entry] of due) {
        if (signal.aborted) return;
        // A source without its partitions has nothing to scan into.
        if (unbound.has(entry.source) || clock.monotonicMs() < entry.atMs)
          continue;
        const wait = await scanOnce(scan);
        entry.atMs = clock.monotonicMs() + wait;
      }
      await clock.sleep(IDLE_MS, signal);
    }
  }

  /** Both loops need the partitions, so the sources are bound first. */
  async function run(): Promise<void> {
    await bind();
    await Promise.all([refreshLoop(), scanLoop()]);
  }

  const running = run();
  return {
    wake: alarm.wake,
    async [Symbol.asyncDispose]() {
      stopping.abort();
      await running;
    },
  };
}
