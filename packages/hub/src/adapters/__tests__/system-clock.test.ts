import { describe, expect, test } from "bun:test";
import { createSystemClock } from "../system-clock.ts";

/** A signal that counts the listeners currently attached to it. */
function countingSignal() {
  const controller = new AbortController();
  let attached = 0;
  const signal = controller.signal;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (...args: Parameters<typeof add>) => {
    attached += 1;
    add(...args);
  };
  signal.removeEventListener = (...args: Parameters<typeof remove>) => {
    attached -= 1;
    remove(...args);
  };
  return { controller, signal, attached: () => attached };
}

describe("system clock", () => {
  test("wall time is the current epoch in whole milliseconds", () => {
    const clock = createSystemClock();
    const before = Temporal.Now.instant().epochMilliseconds;
    const wall = clock.wallMs();
    expect(Number.isSafeInteger(wall)).toBe(true);
    expect(Math.abs(wall - before)).toBeLessThan(5_000);
  });

  test("elapsed time never goes backwards", () => {
    const clock = createSystemClock();
    const first = clock.monotonicMs();
    expect(clock.monotonicMs()).toBeGreaterThanOrEqual(first);
  });

  test("a sample is in [0, 1)", () => {
    const clock = createSystemClock();
    for (let draw = 0; draw < 100; draw += 1) {
      const sample = clock.sample();
      expect(sample).toBeGreaterThanOrEqual(0);
      expect(sample).toBeLessThan(1);
    }
  });

  test("a sleep that elapses removes its listener", async () => {
    const clock = createSystemClock();
    const { signal, attached } = countingSignal();
    expect(await clock.sleep(0, signal)).toBe("elapsed");
    expect(attached()).toBe(0);
  });

  test("a sleep ends as soon as its signal aborts, without waiting out the delay", async () => {
    const clock = createSystemClock();
    const { controller, signal, attached } = countingSignal();
    const sleeping = clock.sleep(3_600_000, signal);
    expect(attached()).toBe(1);
    controller.abort();
    expect(await sleeping).toBe("aborted");
  });

  test("a sleep on an already aborted signal returns at once", async () => {
    const clock = createSystemClock();
    const controller = new AbortController();
    controller.abort();
    expect(await clock.sleep(3_600_000, controller.signal)).toBe("aborted");
  });

  test("a sleep above the 32-bit timer maximum does not fire at once and stays abortable", async () => {
    const clock = createSystemClock();
    const { controller, signal, attached } = countingSignal();
    let settled = false;
    const sleeping = clock.sleep(2_147_483_647 + 1_000, signal).then((end) => {
      settled = true;
      return end;
    });
    await clock.sleep(25);
    expect(settled).toBe(false);
    expect(attached()).toBe(1);
    controller.abort();
    expect(await sleeping).toBe("aborted");
  });
});
