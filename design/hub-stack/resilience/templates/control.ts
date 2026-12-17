import { expect, jest, test } from "bun:test";
import {
  BrokenCircuitError,
  ConsecutiveBreaker,
  ConstantBackoff,
  circuitBreaker,
  handleAll,
  retry,
} from "cockatiel";

const breaker = (initialState?: unknown) =>
  circuitBreaker(handleAll, {
    breaker: new ConsecutiveBreaker(1),
    halfOpenAfter: 100,
    initialState,
  });

test("two restored policies act independently of each other and retry timers", async () => {
  jest.useFakeTimers({ now: 1000 });
  try {
    const policy = breaker();
    await expect(
      policy.execute(() => Promise.reject(new Error("down"))),
    ).rejects.toThrow("down");
    const saved = JSON.stringify(policy.toJSON());
    const copies = [breaker(JSON.parse(saved)), breaker(JSON.parse(saved))];
    await expect(policy.execute(() => 1)).rejects.toThrow(BrokenCircuitError);

    const reader = retry(handleAll, {
      maxAttempts: 1,
      backoff: new ConstantBackoff(100),
    });
    const waiting = Promise.withResolvers<void>();
    reader.onRetry(() => waiting.resolve());
    let attempts = 0;
    const pending = reader.execute(() => {
      attempts += 1;
      if (attempts === 1) throw new Error("down");
      return attempts;
    });
    await waiting.promise;
    jest.setSystemTime(1100);
    const release = Promise.withResolvers<void>();
    let probes = 0;
    const replies = copies.map((copy) =>
      copy.execute(() => {
        probes += 1;
        return release.promise;
      }),
    );
    expect(probes).toBe(2);
    release.resolve();
    await Promise.all(replies);
    expect(attempts).toBe(1);
    const fresh = breaker();
    await expect(
      fresh.execute(() => Promise.reject(new Error("down"))),
    ).rejects.toThrow("down");
    jest.advanceTimersByTime(100);
    expect(await pending).toBe(2);
    expect(Date.now()).toBe(1200);
    expect(await fresh.execute(() => 1)).toBe(1);
  } finally {
    jest.useRealTimers();
  }
});
