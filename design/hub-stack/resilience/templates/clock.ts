import { strict as assert } from "node:assert";
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

// No global timer patches. Both sleepers must have registered before advancing.
const trial = Effect.gen(function* () {
  const events: string[] = [];
  const after = (delay: number, name: string) =>
    Effect.sleep(delay).pipe(
      Effect.map(() => events.push(name)),
      Effect.forkChild,
    );
  const retry = yield* after(50, "retry");
  const cancelled = yield* after(100, "cancelled");
  yield* TestClock.adjust(49);
  assert.deepEqual(events, []);
  yield* Fiber.interrupt(cancelled);
  yield* TestClock.adjust(1);
  yield* Fiber.join(retry);
  assert.deepEqual(events, ["retry"]);
  assert.equal(yield* Clock.currentTimeMillis, 50);
  assert.equal(yield* Clock.monotonicTimeNanos, 50_000_000n);
  yield* TestClock.setTime(10);
  assert.equal(yield* Clock.currentTimeMillis, 10);
  assert.equal(yield* Clock.monotonicTimeNanos, 50_000_000n);
  yield* TestClock.adjust(100);
  assert.deepEqual(events, ["retry"]);
  assert.equal(yield* Clock.monotonicTimeNanos, 150_000_000n);
});

await Effect.runPromise(Effect.provide(trial, TestClock.layer()));
console.log("Clock, sleep, interruption and rollback checked");
