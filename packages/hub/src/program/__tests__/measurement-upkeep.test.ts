import { setImmediate } from "node:timers";
import { expect, test } from "bun:test";
import { createScriptedClock } from "../../core/__tests__/scripted-clock.ts";
import { startMeasurementUpkeep } from "../measurement-upkeep.ts";

test("upkeep gives ready callbacks a turn between decisions, including across partitions", async () => {
  const clock = createScriptedClock();
  const order: string[] = [];
  const last = Promise.withResolvers<void>();
  let steps = 0;
  await using _upkeep = startMeasurementUpkeep({
    clock,
    storage: {
      measuredPartitions: () => ["repo:one", "work"],
      async maintainMeasurements(partition) {
        steps += 1;
        order.push(`${partition} step ${steps}`);
        if (steps === 3) last.resolve();
        else {
          const decided = steps;
          setImmediate(() => order.push(`ready after ${decided}`));
        }
        return steps === 1
          ? { ok: true, changed: false, more: true }
          : { ok: true, changed: false };
      },
    },
    onDefect: ({ cause }) => {
      expect.unreachable(cause);
    },
  });
  await clock.advance(60_000);
  await last.promise;
  expect(order).toEqual([
    "repo:one step 1",
    "ready after 1",
    "repo:one step 2",
    "ready after 2",
    "work step 3",
  ]);
});
