import { observeLoopPass } from "../adapters/loop-stalls.ts";
// Scope: what keeps the intake of a running Hub moving. One loop binds the
// sources and lets held dependencies recover. Each partition has a loop of its
// own that finishes notices and reads what deliveries left stale, and each scan
// and each listing of a repository's open issues has one too, so a busy source holds up no other. No loop runs a pass beside
// itself, and a stop ends them all between two steps.
import { type SourceKind, sourceKindOf } from "@jig/protocol/source-kind";
import type { HubClock } from "../core/clock.ts";
import { inventoryTarget, trackerPartition } from "../storage/index.ts";
import {
  type MergeabilityOptions,
  watchBaseMergeability,
} from "./base-mergeability.ts";
import type { ConfiguredSource, ScanTarget } from "./bound-scope.ts";
import { faultKind, type OnDefect } from "./defect.ts";
import type { ReadFirst } from "./read-first.ts";
import { notifyWork, type WorkNotice } from "./drain.ts";
import type {
  EnumeratedScan,
  ScanRequest,
  ScanResult,
} from "./inventory-scan.ts";
import type { IssueLister } from "./issue-listing.ts";
import type { SourceRefresher } from "./refresh.ts";
import type { SourceScope } from "./scope.ts";
import { subjectPartition } from "./targets.ts";

export interface ScheduleOptions extends WorkNotice {
  readonly clock: HubClock;
  readonly sources: readonly ConfiguredSource[];
  readonly scope: SourceScope;
  readonly refresher: SourceRefresher;
  readonly scanner: {
    scan(request: ScanRequest): Promise<ScanResult>;
    confirmMissing(scan: EnumeratedScan): Promise<void>;
  };
  /** Lists the open issues of a repository, when a source is one. */
  readonly lister?: IssueLister;
  /** What lists the open issues of a tracker's namespace, by the kind of the
   * tracker. A tracker of a kind without one is only scanned. */
  readonly trackerListers?: ReadonlyMap<SourceKind, IssueLister | undefined>;
  readonly pulls?: IssueLister;
  /** Reads what waits for its first full read, before any other pull. */
  readonly readFirst?: ReadFirst | undefined;
  /** A source was found bound to this Hub, so its partitions exist. */
  readonly onServed?: (partition: string) => unknown;
  readonly mergeability?: MergeabilityOptions;
  /** Refreshes each GitHub repository's visual icon when unseen or moved. */
  readonly icons?: IssueLister | undefined;
  /** Let each held dependency try its recovery check, if that is due. */
  readonly recover: (signal: AbortSignal) => Promise<void>;
  readonly onDefect: OnDefect;
}

export interface SourceSchedule extends AsyncDisposable {
  /** A delivery or a report was recorded: read what is stale soon. */
  wake(): void;
  /** A binding changed: check the sources that are not served yet soon. */
  rebind(): void;
  /** A connector listed a whole scope: ask about the rows it missed. */
  confirmMissing(scan: EnumeratedScan): void;
  /** The sources that nothing is read from, because the last check did not find
   * them served, and those that refused or put off their last listing, or their
   * last scan when nothing lists them. */
  short(): readonly ConfiguredSource[];
  /** When every listing of a source last came through, the oldest of them.
   * Undefined until each has once since the start. */
  readAt(source: ConfiguredSource): number | undefined;
}

/** Deliveries for one item within this time lead to one more read of it. */
const COLLAPSE_MS = 10_000;
/** The longest a hold that has ended waits for the next pass. */
const IDLE_MS = 30_000;
const PASS_READS = 100;
const SCAN_MS = 3_600_000;
/** An issue whose delivery was lost is known after this long. */
const LIST_MS = 300_000;
/** How soon a listing that is due early is noticed. */
const DUE_LOOK_MS = 10_000;
/** Poll checks and threads even when a pull’s update time stays the same. */
const PULL_MS = 90_000;
/** When a source that could not be bound or scanned is asked again. */
const RETRY_MS = 300_000;
/** How many sources are asked about at one time. Each check takes a registry
 * several requests, which GitHub limits when many come together. */
const CHECKS = 4;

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
  const refused = new Set<ConfiguredSource>();
  /** The sources whose last listing, or scan when nothing lists them, came to
   * nothing. */
  const unlisted = new Map<IssueLister | ScanTarget, Set<ConfiguredSource>>();
  /** When each listing or scan last came through, by source. */
  const readTimes = new Map<
    IssueLister | ScanTarget,
    Map<ConfiguredSource, number>
  >();
  const bindAlarm = wakeable(clock);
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
    const startedAtMs = clock.monotonicMs();
    const due = [...unbound]
      .filter(([, dueAtMs]) => dueAtMs <= startedAtMs)
      .map(([source]) => source);
    await Promise.all(Array.from({ length: CHECKS }, () => bindNext(due)));
  }

  /** Check the sources of one list until it is empty. */
  async function bindNext(due: ConfiguredSource[]): Promise<void> {
    for (;;) {
      const source = signal.aborted ? undefined : due.shift();
      if (source === undefined) return;
      unbound.set(source, clock.monotonicMs() + RETRY_MS);
      const partition = subjectPartition(source.subject);
      await step(partition, async () => {
        const answer = await scope.check(source.subject, true, signal);
        if (answer.kind === "served") {
          unbound.delete(source);
          options.onServed?.(partition);
        } else
          onDefect({
            stage: "scope",
            partition,
            cause: answer.kind === "outside" ? "not-bound" : answer.cause,
          });
      });
      if (unbound.has(source)) refused.add(source);
      else refused.delete(source);
      checked.get(source)?.resolve();
    }
  }

  async function bindLoop(): Promise<void> {
    while (!signal.aborted) {
      await observeLoopPass("source-bind", bind);
      await bindAlarm.wait(IDLE_MS, signal);
    }
    // A stop can come before the first check of a source.
    for (const { resolve } of checked.values()) resolve();
  }

  async function recoverLoop(): Promise<void> {
    while (!signal.aborted) {
      await observeLoopPass("source-circuit-recovery", () =>
        step("work", () => options.recover(signal)),
      );
      await clock.sleep(IDLE_MS, signal);
    }
  }

  /** A listing or scan ended. One that did not come through leaves the source
   * short until the next one does. */
  function noteRead(
    part: IssueLister | ScanTarget,
    source: ConfiguredSource,
    whole: boolean,
  ) {
    const behind = unlisted.get(part) ?? new Set();
    unlisted.set(part, behind);
    if (!whole) {
      behind.add(source);
      return;
    }
    behind.delete(source);
    const times = readTimes.get(part) ?? new Map<ConfiguredSource, number>();
    readTimes.set(part, times.set(source, options.nowMs()));
  }

  /** What tells how old a source's facts are: its listings, or its hourly
   * scans when nothing lists it. */
  function readParts({
    subject,
    scans,
  }: ConfiguredSource): readonly (IssueLister | ScanTarget)[] {
    const listers =
      subject.kind === "repository"
        ? [options.lister, options.pulls]
        : [
            options.trackerListers?.get(
              sourceKindOf(subject.trackerInstanceId),
            ),
          ];
    const used = listers.filter((lister) => lister !== undefined);
    return used.length > 0 ? used : scans;
  }

  async function refreshOnce(partition: string): Promise<void> {
    // Carrying obligations over takes no read, so a long backlog must not hold
    // up the reads a delivery named. The pass still ends with its drain.
    const drained = notifyWork(options, partition, signal);
    try {
      const pass = await refresher.refreshPending(partition, {
        limit: PASS_READS,
        signal,
        readFirst: options.readFirst,
      });
      for (const { result } of pass)
        if (result.kind === "refused")
          onDefect({ stage: "refresh", partition, cause: result.code });
    } finally {
      await drained;
    }
  }

  async function refreshLoop(partition: string, alarm: Alarm): Promise<void> {
    while (!signal.aborted) {
      const startedAtMs = clock.monotonicMs();
      await observeLoopPass("source-refresh", () =>
        step(partition, () => refreshOnce(partition)),
      );
      await alarm.wait(IDLE_MS, signal);
      const early = COLLAPSE_MS - (clock.monotonicMs() - startedAtMs);
      if (early > 0) await clock.sleep(early, signal);
    }
  }

  /** Scan once. Answers how long to wait for the next scan: from the start of
   * this one, or until the hold that stopped it ends. */
  async function scanOnce(
    source: ConfiguredSource,
    target: ScanTarget,
  ): Promise<number> {
    const { partition, scope } = target;
    const startedAtMs = clock.monotonicMs();
    let dueAtMs = startedAtMs + RETRY_MS;
    let whole = false;
    await step(partition, async () => {
      const result = await scanner.scan({
        partition,
        scope,
        signal,
        // The listing finds new issues. Only this finds a pull no delivery named.
        ...(scope.kind === "pulls" ? { readOpen: true } : {}),
      });
      if (result.kind === "completed") {
        dueAtMs = startedAtMs + SCAN_MS;
        whole = true;
      } else if (result.kind === "refused")
        onDefect({ stage: "refresh", partition, cause: result.code });
      else if (result.holdUntilAtMs !== undefined)
        dueAtMs = Math.min(
          startedAtMs + SCAN_MS,
          Math.max(
            dueAtMs,
            clock.monotonicMs() + result.holdUntilAtMs - options.nowMs(),
          ),
        );
    });
    if (!signal.aborted && readParts(source).includes(target))
      noteRead(target, source, whole);
    return Math.max(0, dueAtMs - clock.monotonicMs());
  }

  async function scanLoop(
    source: ConfiguredSource,
    target: ScanTarget,
  ): Promise<void> {
    while (!signal.aborted) {
      // A source without its partitions has nothing to scan into.
      const wait = unbound.has(source)
        ? IDLE_MS
        : await observeLoopPass("source-scan", () => scanOnce(source, target));
      await clock.sleep(wait, signal);
    }
  }

  /** List the open issues of a repository once. Answers how long to wait. */
  async function listOnce(
    source: ConfiguredSource,
    lister: IssueLister,
    { partition, repositoryId }: { partition: string; repositoryId: string },
    interval: number,
  ): Promise<number> {
    const due = clock.monotonicMs() + interval;
    let hold = 0;
    let whole = false;
    await step(partition, async () => {
      const { holdUntilAtMs, short } = await lister.list(repositoryId, signal);
      whole = !short;
      if (holdUntilAtMs !== null) hold = holdUntilAtMs - options.nowMs();
    });
    if (!signal.aborted) noteRead(lister, source, whole);
    return Math.min(Math.max(0, due - clock.monotonicMs(), hold), SCAN_MS);
  }

  /** Wait for the next listing. A lister can end that early. */
  async function untilListing(lister: IssueLister, ms: number) {
    const until = clock.monotonicMs() + ms;
    const look = lister.isDue ? DUE_LOOK_MS : ms;
    let left = ms;
    do {
      await clock.sleep(Math.min(left, look), signal);
      left = until - clock.monotonicMs();
    } while (left > 0 && !signal.aborted && !lister.isDue?.());
  }

  async function listLoop(
    source: ConfiguredSource,
    lister: IssueLister | undefined,
    interval: number,
    pass: "source-issues" | "source-pulls" | "source-icons" | "source-tracker",
  ): Promise<void> {
    const { subject } = source;
    if (!lister) return;
    const listed =
      subject.kind === "repository"
        ? {
            partition: trackerPartition(subject.forgeId),
            repositoryId: subject.repoId,
          }
        : {
            partition: trackerPartition(subject.trackerInstanceId),
            repositoryId: subject.trackerNamespace,
          };
    while (!signal.aborted) {
      const wait = unbound.has(source)
        ? IDLE_MS
        : await observeLoopPass(pass, () =>
            listOnce(source, lister, listed, interval),
          );
      await untilListing(lister, wait);
    }
  }

  async function watchMergeability() {
    const mergeability = options.mergeability;
    if (!mergeability) return;
    const owners = Map.groupBy(
      sources.filter(({ subject }) => subject.kind === "repository"),
      ({ subject }) => (subject.kind === "repository" ? subject.ownerId : ""),
    );
    await Promise.all(
      [...owners.values()].map(async (group) => {
        await Promise.all(group.map((source) => checked.get(source)?.promise));
        const repositories = group.flatMap((source) => {
          const { subject } = source;
          return subject.kind === "repository"
            ? [
                {
                  partition: subjectPartition(subject),
                  repositoryId: subject.repoId,
                  bound: () => !unbound.has(source),
                },
              ]
            : [];
        });
        await watchBaseMergeability(mergeability, repositories, signal);
      }),
    );
  }

  /** The loops of one source need its partitions, so its check comes first. */
  async function sourceLoops(source: ConfiguredSource): Promise<void> {
    await checked.get(source)?.promise;
    const { subject } = source;
    await Promise.all([
      ...(subject.kind === "repository"
        ? [
            listLoop(source, options.lister, LIST_MS, "source-issues"),
            listLoop(source, options.pulls, PULL_MS, "source-pulls"),
            listLoop(source, options.icons, LIST_MS, "source-icons"),
          ]
        : [
            listLoop(
              source,
              options.trackerListers?.get(
                sourceKindOf(subject.trackerInstanceId),
              ),
              LIST_MS,
              "source-tracker",
            ),
          ]),
      ...source.scans.flatMap((target) => {
        const { partition } = target;
        // Sources on one tracker share a partition, which one loop serves.
        const alarm = read.has(partition) ? undefined : alarms.get(partition);
        read.add(partition);
        return [
          scanLoop(source, target),
          ...(alarm === undefined ? [] : [refreshLoop(partition, alarm)]),
        ];
      }),
    ]);
  }

  async function run(): Promise<void> {
    await Promise.all([
      bindLoop(),
      recoverLoop(),
      watchMergeability(),
      ...sources.map(sourceLoops),
    ]);
  }

  const running = run();
  /** The last scan a connector completed of each scope, until its turn. */
  const listed = new Map<string, EnumeratedScan>();
  let confirming: Promise<void> | undefined;

  /** Ask about one scan at a time, so that many of them share what the source
   * allows with the deliveries. */
  async function confirmListed(): Promise<void> {
    for (const [scope, scan] of listed) {
      if (signal.aborted) return;
      listed.delete(scope);
      await observeLoopPass("source-confirm-missing", () =>
        step(scan.partition, () => scanner.confirmMissing({ ...scan, signal })),
      );
    }
    confirming = undefined;
  }

  return {
    confirmMissing(scan) {
      if (signal.aborted) return;
      // A later scan of the scope asks about the same rows and more.
      const scope = JSON.stringify([
        scan.partition,
        inventoryTarget(scan.scope),
      ]);
      listed.delete(scope);
      listed.set(scope, scan);
      confirming ??= confirmListed();
    },
    wake() {
      for (const alarm of alarms.values()) alarm.wake();
    },
    rebind() {
      for (const source of unbound.keys()) unbound.set(source, 0);
      bindAlarm.wake();
    },
    short: () => [
      ...refused.union(new Set([...unlisted.values()].flatMap((s) => [...s]))),
    ],
    readAt(source) {
      const times = readParts(source).map((part) =>
        readTimes.get(part)?.get(source),
      );
      const known = times.filter((time) => time !== undefined);
      return known.length > 0 && known.length === times.length
        ? Math.min(...known)
        : undefined;
    },
    async [Symbol.asyncDispose]() {
      stopping.abort();
      await Promise.all([running, confirming]);
    },
  };
}
