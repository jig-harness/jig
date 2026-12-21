// Scope: publisher pauses end early only where the event resolves the wait.
import { strict as assert } from "node:assert";
import { expect, jest, test } from "bun:test";
import { keepLease, pause } from "../../packages/dispatcher/src/host/lease.ts";
import type { Grant, Renewal } from "../../packages/dispatcher/src/host/hub.ts";
import { createPublisher } from "../../packages/dispatcher/src/publisher/publish.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { publisherScratch } from "./publisher-fixture.ts";

const clock = {
  now: () => Temporal.Now.instant().epochMilliseconds,
  sleep: () => Promise.resolve(),
};

test("a renewal wakes publication when it clears a lease obstacle", async () => {
  const grant = {
    leaseId: "lease-wake",
    endsAtMs: clock.now() + 90_000,
  } as Grant;
  let calls = 0;
  let held = true;
  const renew = async (): Promise<Renewal> => {
    calls++;
    return {
      leaseId: grant.leaseId,
      endsAtMs: grant.endsAtMs,
      ...(held
        ? { status: "work-stopped", stopReason: "hold" }
        : { status: "renewed" }),
    };
  };
  await using lease = keepLease({ renew }, clock, grant, () => undefined, true);
  expect(lease.obstacle()).toBe("hub");
  const wake = lease.wakeSignal();
  lease.renewNow();
  await eventually("hold confirmed", () => lease.obstacle() === "hold");
  expect(wake.aborted).toBe(false);

  lease.renewNow();
  await eventually("hold confirmed again", () => calls >= 2);
  expect(wake.aborted).toBe(false);

  held = false;
  lease.renewNow();
  await eventually("hold cleared", () => wake.aborted);
  expect(lease.obstacle()).toBeUndefined();

  const steady = lease.wakeSignal();
  lease.renewNow();
  await eventually("unchanged lease renewed", () => calls >= 4);
  expect(steady.aborted).toBe(false);
});

test("the lease of an earlier process is not asked for before its result is there", async () => {
  const grant = { leaseId: "l", endsAtMs: clock.now() + 90_000 } as Grant;
  let calls = 0;
  const renew = async (): Promise<Renewal> => {
    calls += 1;
    return { ...grant, status: "renewed" };
  };
  jest.useFakeTimers();
  try {
    await using lease = keepLease(
      { renew },
      clock,
      grant,
      () => undefined,
      true,
    );
    const settle = async () => {
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    };
    jest.advanceTimersByTime(3_600_000);
    await settle();
    expect(calls).toBe(0);
    lease.renewNow();
    await settle();
    expect(calls).toBe(1);
  } finally {
    jest.useRealTimers();
  }
});

test("lease notifications leave the stale-evidence retry window intact", async () => {
  await using host = publisherScratch();
  let unblocked = new AbortController();
  const waits: number[] = [];
  let rechecks = 0;
  const request = host.request(host.propose(host.patch()));
  const publisher = createPublisher({
    instanceId: "instance",
    directory: host.state,
    settings: host.settings({ approval: false }),
    effects: {
      async perform() {
        return { state: "not-started", code: "stale-revision", reported: true };
      },
    },
    report: async () => undefined,
    now: clock.now,
    sleep: async (ms, signal) => {
      for (let i = 0; i < 50; i++) {
        unblocked.abort();
        unblocked = new AbortController();
      }
      expect(signal?.aborted).toBe(false);
      waits.push(ms);
    },
  });
  const result = await publisher.publish({
    ...request,
    leaseWake: () => unblocked.signal,
    recheck: () => rechecks++,
  });
  expect(result).toMatchObject({ state: "person" });
  expect(rechecks).toBe(24);
  expect(waits).toEqual(Array(24).fill(5_000));
  expect(host.forge.pulls).toHaveLength(0);
});

test("lease notifications cannot accelerate forge outage retries", async () => {
  await using host = publisherScratch();
  host.forge.unread.push(503, 503, 503);
  let unblocked = new AbortController();
  const waits: number[] = [];
  const publisher = createPublisher({
    instanceId: "instance",
    directory: host.state,
    settings: host.settings({ approval: false }),
    effects: host.effects,
    report: async () => undefined,
    now: clock.now,
    sleep: async (ms, signal) => {
      unblocked.abort();
      unblocked = new AbortController();
      expect(signal?.aborted).toBe(false);
      waits.push(ms);
    },
  });
  const result = await publisher.publish({
    ...host.request(host.propose(host.patch())),
    leaseWake: () => unblocked.signal,
  });

  expect(waits).toEqual([5_000, 10_000, 20_000]);
  expect(result).toEqual({ state: "published", pullRequest: 41 });
  expect(host.forge.pulls).toHaveLength(1);
});

test("a cleared lease obstacle interrupts the pause and publishes once", async () => {
  await using host = publisherScratch();
  let held = true;
  const wake = new AbortController();
  const waiting = Promise.withResolvers<AbortSignal>();
  const publisher = createPublisher({
    instanceId: "instance",
    directory: host.state,
    settings: host.settings({ approval: false }),
    effects: host.effects,
    report: async (result) => {
      host.reports.push(result);
    },
    now: clock.now,
    sleep: (ms, signal) => {
      assert(signal);
      waiting.resolve(signal);
      return pause(ms, signal);
    },
  });
  const request = {
    ...host.request(host.propose(host.patch())),
    obstacle: () => (held ? ("hold" as const) : undefined),
    leaseWake: () => wake.signal,
  };
  const done = publisher.publish(request);
  try {
    const signal = await waiting.promise;
    expect(signal.aborted).toBe(false);
    expect(host.remote.branches()).toEqual(["main"]);
    held = false;
    wake.abort();
    expect(signal.aborted).toBe(true);
    expect(await done).toEqual({ state: "published", pullRequest: 41 });
    expect(host.forge.pulls).toHaveLength(1);
  } finally {
    host.stop.abort();
    await done;
  }
});
