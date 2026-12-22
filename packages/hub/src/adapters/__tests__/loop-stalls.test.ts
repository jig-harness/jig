import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import {
  countLoopRead,
  enableLoopStalls,
  measureLoopWork,
  observeLoopPass,
  type LoopStall,
} from "../loop-stalls.ts";

function fixture() {
  const emitted: LoopStall[] = [];
  let time = 0;
  const monitor = enableLoopStalls({
    now: () => time,
    emit: (stall) => emitted.push(stall),
    limitMs: 50,
  });
  return { monitor, emitted, spend: (ms: number) => (time += ms) };
}

test("counts synchronous work across awaits without counting time spent waiting", async () => {
  const { monitor, emitted, spend } = fixture();
  using stalls = monitor;
  const gate = Promise.withResolvers<void>();
  const pass = observeLoopPass("rounds", async () => {
    spend(40);
    countLoopRead(2);
    await gate.promise;
    await Promise.resolve();
    measureLoopWork(() => {
      spend(30);
      countLoopRead(6);
      measureLoopWork(() => {
        spend(25);
        countLoopRead(0, 10);
      });
    });
  });
  await setImmediate();
  spend(2_000);
  expect(emitted).toEqual([]);
  gate.resolve();
  await pass;
  await setImmediate();
  expect(emitted).toEqual([
    { name: "rounds", milliseconds: 55, rows: 6, bytes: 10 },
  ]);
  expect(stalls.worst()).toEqual(emitted[0] ?? null);
});

test("groups adjacent measured work and isolates interleaved operations", async () => {
  const { monitor, emitted, spend } = fixture();
  using stalls = monitor;
  await Promise.all([
    observeLoopPass("pickups", async () => {
      countLoopRead(2);
      spend(40);
      await Promise.resolve();
      measureLoopWork(() => spend(25));
    }),
    observeLoopPass("request.work", () => {
      countLoopRead(0, 99);
      spend(55);
    }),
  ]);
  await setImmediate();
  expect(emitted).toEqual([
    { name: "request.work", milliseconds: 55, rows: 0, bytes: 99 },
    { name: "pickups", milliseconds: 65, rows: 2, bytes: 0 },
  ]);
  expect(stalls.worst()?.name).toBe("pickups");
});

test("expires each sample an hour after its measured work finished", async () => {
  const { monitor, spend } = fixture();
  using stalls = monitor;
  observeLoopPass("upkeep", () => spend(100));
  spend(400);
  observeLoopPass("push", () => spend(60));
  await setImmediate();
  spend(3_599_540);
  expect(stalls.worst()?.name).toBe("push");
  spend(460);
  expect(stalls.worst()).toBeNull();
});
