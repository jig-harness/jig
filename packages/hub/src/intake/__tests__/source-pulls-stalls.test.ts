import { expect, test } from "bun:test";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import {
  countLoopRead,
  enableLoopStalls,
  type LoopStall,
  measureLoopWork,
  observeLoopPass,
} from "../../adapters/loop-stalls.ts";
import { createPullLister } from "../issue-listing.ts";
import type { CapturedTarget } from "../../storage/index.ts";

const PARTITION = 'repo:["github.com","1001"]';
const target = (n: number): CapturedTarget => ({
  partition: PARTITION,
  target: JSON.stringify(["pull", n]),
  watermark: 1,
});

async function runMeasured(
  spend: Partial<
    Record<
      "targets" | "firstReads" | "read" | "refresh" | "skipped",
      { readonly ms: number; readonly rows?: number; readonly bytes?: number }
    >
  >,
  exhausted = false,
): Promise<readonly LoopStall[]> {
  let nowMs = 0;
  const emitted: LoopStall[] = [];
  const burn = (step: keyof typeof spend) => {
    const cost = spend[step];
    if (!cost) return;
    measureLoopWork(() => {
      nowMs += cost.ms;
      if (cost.rows || cost.bytes)
        countLoopRead(cost.rows ?? 0, cost.bytes ?? 0);
    });
  };
  {
    using _stalls = enableLoopStalls({
      emit: (stall) => emitted.push(stall),
      limitMs: 100,
      now: () => nowMs,
    });
    const lister = createPullLister({
      targets: () => {
        burn("targets");
        return [target(1), target(2)];
      },
      readFirst: async () => {
        await Promise.resolve();
        burn("firstReads");
        return { read: [], more: false };
      },
      reader: {
        readPulls: async (_repoId, idle) => {
          await yieldImmediate();
          burn("read");
          return idle.map(() => ({ ok: true as const, value: {} as never }));
        },
      },
      refresher: {
        refreshBatch: async (batch, read) => {
          await read(batch);
          burn("refresh");
          return exhausted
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
          await Promise.resolve();
          burn("skipped");
        },
      },
      onDefect: () => undefined,
    });
    await observeLoopPass("source-pulls", () =>
      lister.list("1001", new AbortController().signal),
    );
    await yieldImmediate();
  }
  return emitted;
}

test("source-pulls attributes slow stalls to the exact step", async () => {
  expect(await runMeasured({ targets: { ms: 150, rows: 300 } })).toEqual([
    { name: "source-pulls.targets", milliseconds: 150, rows: 300, bytes: 0 },
  ]);

  expect(await runMeasured({ firstReads: { ms: 150, rows: 55 } })).toEqual([
    { name: "source-pulls.first-reads", milliseconds: 150, rows: 55, bytes: 0 },
  ]);

  // Network read and synchronous batch recording in the same event-loop turn
  // report separately with their own bytes and rows.
  expect(
    await runMeasured({
      read: { ms: 140, bytes: 4096 },
      refresh: { ms: 180, rows: 797 },
    }),
  ).toEqual([
    { name: "source-pulls.read", milliseconds: 140, rows: 0, bytes: 4096 },
    { name: "source-pulls.refresh", milliseconds: 180, rows: 797, bytes: 0 },
  ]);

  expect(await runMeasured({ skipped: { ms: 210, rows: 600 } }, true)).toEqual([
    {
      name: "source-pulls.skipped-readiness",
      milliseconds: 210,
      rows: 600,
      bytes: 0,
    },
  ]);
});
