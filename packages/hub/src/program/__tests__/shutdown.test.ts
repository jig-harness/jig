import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { startedBeforeStop } from "../shutdown.ts";

test("a stop unwinds startup before pending work completes", async () => {
  const seed = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<void>();
  const order: string[] = [];
  async function start() {
    await using _worker = {
      async [Symbol.asyncDispose]() {
        order.push("dispose");
        seed.resolve();
        await seed.promise;
      },
    };
    if (!(await startedBeforeStop(seed.promise, stop.promise))) return;
    order.push("running");
  }
  const running = start();
  stop.resolve();
  const finished = await Promise.race([
    running.then(() => true),
    setImmediate().then(() => false),
  ]);
  seed.resolve();
  await running;
  expect(finished).toBe(true);
  expect(order).toEqual(["dispose"]);
});

test("startup finishes if the work settles first", async () => {
  const seed = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<void>();
  const started = startedBeforeStop(seed.promise, stop.promise);
  seed.resolve();
  await expect(started).resolves.toBe(true);
});
