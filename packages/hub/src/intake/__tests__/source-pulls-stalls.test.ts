import { expect, test } from "bun:test";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import {
  countLoopRead,
  enableLoopStalls,
  type LoopStall,
  measureLoopWork,
  observeLoopPass,
} from "../../adapters/loop-stalls.ts";
import type { CapturedTarget } from "../../storage/index.ts";
import { createPullLister } from "../issue-listing.ts";

const PARTITION = 'repo:["github.com","1001"]';
const target = (n: number): CapturedTarget => ({
  partition: PARTITION,
  target: JSON.stringify(["pull", n]),
  watermark: 1,
});

type StepKey = "targets" | "firstReads" | "read" | "refresh" | "skipped";
interface StepCost {
  readonly ms: number;
  readonly rows?: number;
  readonly bytes?: number;
  readonly throwError?: boolean;
  readonly waitMs?: number;
}

interface RunOptions {
  readonly exhausted?: boolean;
  readonly yieldSteps?: boolean;
  readonly onReadStart?: () => Promise<void>;
}

function createMeasuredLister(
  advance: (ms: number) => void,
  spend: Partial<Record<StepKey, StepCost>>,
  options: RunOptions = {},
) {
  const burn = (step: StepKey) => {
    const cost = spend[step];
    if (!cost) return;
    measureLoopWork(() => {
      advance(cost.ms);
      if (cost.rows || cost.bytes)
        countLoopRead(cost.rows ?? 0, cost.bytes ?? 0);
      if (cost.throwError) throw new Error(`boom:${step}`);
    });
  };
  const pause = async (step: StepKey) => {
    const waitMs = spend[step]?.waitMs;
    if (!waitMs) return;
    await yieldImmediate();
    advance(waitMs);
    await yieldImmediate();
  };
  return createPullLister({
    targets: () => {
      burn("targets");
      return [target(1), target(2)];
    },
    readFirst: async () => {
      if (options.yieldSteps) await yieldImmediate();
      else await Promise.resolve();
      await pause("firstReads");
      burn("firstReads");
      return { read: [], more: false };
    },
    reader: {
      readPulls: async (_repoId, idle) => {
        await yieldImmediate();
        if (options.onReadStart) await options.onReadStart();
        await pause("read");
        burn("read");
        return idle.map(() => ({ ok: true as const, value: {} as never }));
      },
    },
    refresher: {
      refreshBatch: async (batch, read) => {
        await read(batch);
        if (options.yieldSteps) await yieldImmediate();
        await pause("refresh");
        burn("refresh");
        return options.exhausted
          ? [
              {
                kind: "unread",
                reason: "budget-exhausted",
                holdUntilAtMs: 999,
              },
            ]
          : batch.map(() => ({ kind: "refreshed" }));
      },
      recordSkippedReadiness: async () => {
        if (options.yieldSteps) await yieldImmediate();
        else await Promise.resolve();
        await pause("skipped");
        burn("skipped");
      },
    },
    onDefect: () => undefined,
  });
}

async function runMeasured(
  spend: Partial<Record<StepKey, StepCost>>,
  options: RunOptions = {},
): Promise<{
  readonly emitted: readonly LoopStall[];
  readonly worst: LoopStall | null;
}> {
  let nowMs = 0;
  const emitted: LoopStall[] = [];
  using stalls = enableLoopStalls({
    emit: (stall) => emitted.push(stall),
    limitMs: 100,
    now: () => nowMs,
  });
  const lister = createMeasuredLister(
    (ms) => {
      nowMs += ms;
    },
    spend,
    options,
  );
  await observeLoopPass("source-pulls", () =>
    lister.list("1001", new AbortController().signal),
  );
  await yieldImmediate();
  return { emitted, worst: stalls.worst() };
}

test("each named source-pulls step reports its own name and no other", async () => {
  const targets = await runMeasured({ targets: { ms: 150, rows: 300 } });
  expect(targets.emitted).toEqual([
    { name: "source-pulls.targets", milliseconds: 150, rows: 300, bytes: 0 },
  ]);
  expect(targets.worst).toEqual(targets.emitted[0] ?? null);

  const firstReads = await runMeasured({ firstReads: { ms: 150, rows: 55 } });
  expect(firstReads.emitted).toEqual([
    { name: "source-pulls.first-reads", milliseconds: 150, rows: 55, bytes: 0 },
  ]);
  expect(firstReads.worst).toEqual(firstReads.emitted[0] ?? null);

  const read = await runMeasured({ read: { ms: 140, bytes: 4096 } });
  expect(read.emitted).toEqual([
    { name: "source-pulls.read", milliseconds: 140, rows: 0, bytes: 4096 },
  ]);
  expect(read.worst).toEqual(read.emitted[0] ?? null);

  const refresh = await runMeasured({ refresh: { ms: 180, rows: 797 } });
  expect(refresh.emitted).toEqual([
    { name: "source-pulls.refresh", milliseconds: 180, rows: 797, bytes: 0 },
  ]);
  expect(refresh.worst).toEqual(refresh.emitted[0] ?? null);

  const skipped = await runMeasured(
    { skipped: { ms: 210, rows: 600 } },
    { exhausted: true },
  );
  expect(skipped.emitted).toEqual([
    {
      name: "source-pulls.skipped-readiness",
      milliseconds: 210,
      rows: 600,
      bytes: 0,
    },
  ]);
  expect(skipped.worst).toEqual(skipped.emitted[0] ?? null);
});

test("two steps sharing one turn keep their own names or combine in Turn 0", async () => {
  const bothTurn0 = await runMeasured({
    targets: { ms: 150, rows: 10 },
    firstReads: { ms: 120, rows: 20 },
  });
  expect(bothTurn0.emitted).toEqual([
    { name: "source-pulls.targets", milliseconds: 150, rows: 10, bytes: 0 },
    { name: "source-pulls.first-reads", milliseconds: 120, rows: 20, bytes: 0 },
  ]);
  expect(bothTurn0.worst).toEqual({
    name: "loop.combined",
    milliseconds: 270,
    rows: 30,
    bytes: 0,
  });

  const combinedTurn0 = await runMeasured({
    targets: { ms: 60, rows: 10 },
    firstReads: { ms: 60, rows: 20 },
  });
  expect(combinedTurn0.emitted).toEqual([
    { name: "loop.combined", milliseconds: 120, rows: 30, bytes: 0 },
  ]);
  expect(combinedTurn0.worst).toEqual(combinedTurn0.emitted[0] ?? null);

  const readAndRefresh = await runMeasured({
    read: { ms: 140, bytes: 4096 },
    refresh: { ms: 180, rows: 797 },
  });
  expect(readAndRefresh.emitted).toEqual([
    { name: "source-pulls.read", milliseconds: 140, rows: 0, bytes: 4096 },
    { name: "source-pulls.refresh", milliseconds: 180, rows: 797, bytes: 0 },
  ]);
});

test("slow waits across awaits emit no loop stall", async () => {
  const waited = await runMeasured(
    {
      targets: { ms: 5 },
      firstReads: { ms: 5, waitMs: 5_000 },
      read: { ms: 5, waitMs: 5_000 },
      refresh: { ms: 5, waitMs: 5_000 },
      skipped: { ms: 5, waitMs: 5_000 },
    },
    { exhausted: true, yieldSteps: true },
  );
  expect(waited.emitted).toEqual([]);
  expect(waited.worst).toBeNull();
});

test.each([
  ["targets", "source-pulls.targets", false],
  ["firstReads", "source-pulls.first-reads", false],
  ["read", "source-pulls.read", false],
  ["refresh", "source-pulls.refresh", false],
  ["skipped", "source-pulls.skipped-readiness", true],
] as const)(
  "a throwing %s step leaves nothing behind for the next turn",
  async (stepKey, expectedName, exhausted) => {
    let nowMs = 0;
    const emitted: LoopStall[] = [];
    using _stalls = enableLoopStalls({
      emit: (stall) => emitted.push(stall),
      limitMs: 100,
      now: () => nowMs,
    });
    const runOnce = async (ms: number, throwError: boolean) => {
      const lister = createMeasuredLister(
        (delta) => {
          nowMs += delta;
        },
        { [stepKey]: { ms, throwError } },
        { exhausted, yieldSteps: true },
      );
      try {
        await observeLoopPass("source-pulls", () =>
          lister.list("1001", new AbortController().signal),
        );
      } catch {
        // Expected on throwing run.
      }
      await yieldImmediate();
    };

    await runOnce(40, true);
    await runOnce(70, false);
    expect(emitted).toEqual([]);

    await runOnce(150, true);
    expect(emitted).toEqual([
      { name: expectedName, milliseconds: 150, rows: 0, bytes: 0 },
    ]);

    emitted.length = 0;
    await runOnce(20, false);
    observeLoopPass("request.work", () => {
      nowMs += 130;
    });
    await yieldImmediate();
    expect(emitted).toEqual([
      { name: "request.work", milliseconds: 130, rows: 0, bytes: 0 },
    ]);
  },
);

test("interleaved passes and unmonitored work never get a source-pulls step name", async () => {
  let nowMs = 0;
  const emitted: LoopStall[] = [];
  const readHeld = Promise.withResolvers<void>();
  const readStarted = Promise.withResolvers<void>();
  using _stalls = enableLoopStalls({
    emit: (stall) => emitted.push(stall),
    limitMs: 100,
    now: () => nowMs,
  });
  const lister = createMeasuredLister(
    (ms) => {
      nowMs += ms;
    },
    { read: { ms: 10 }, refresh: { ms: 10 } },
    {
      yieldSteps: true,
      async onReadStart() {
        readStarted.resolve();
        await readHeld.promise;
      },
    },
  );
  const running = observeLoopPass("source-pulls", () =>
    lister.list("1001", new AbortController().signal),
  );
  await readStarted.promise;
  observeLoopPass("request.work", () => {
    nowMs += 160;
    countLoopRead(12);
  });
  await yieldImmediate();
  measureLoopWork(() => {
    nowMs += 200;
  });
  await yieldImmediate();
  readHeld.resolve();
  await running;
  await yieldImmediate();
  expect(emitted).toEqual([
    { name: "request.work", milliseconds: 160, rows: 12, bytes: 0 },
  ]);
});
