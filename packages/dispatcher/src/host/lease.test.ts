import { expect, mock, test } from "bun:test";
import {
  EnrollmentFailure,
  HubRefusal,
} from "@jig/protocol/enrollment-failure";
import type { Grant, Renewal } from "./hub.ts";
import {
  keepLease,
  ReservationWaitEnded,
  untilHubRead,
  untilRead,
} from "./lease.ts";
import { ProgramFailed } from "./process.ts";

test.each([
  ["lease-expired", "lease-lapsed"],
  ["lease-lost", "lease-lapsed"],
  ["work-stopped", "stopped"],
  ["host-shutdown", "host-shutdown"],
])(
  "a Hub read preserves the %s cancellation",
  async (reason, releaseReason) => {
    const cutoff = new AbortController();
    const read = mock(async () => {
      cutoff.abort(reason);
      throw new EnrollmentFailure("hub-unreachable", "The Hub did not answer");
    });
    await expect(untilHubRead(read, cutoff.signal)).rejects.toMatchObject({
      releaseReason,
    });
    expect(read).toHaveBeenCalledTimes(1);
  },
);

test("renewing the lease cannot extend the evidence read deadline", async () => {
  const deadline = new AbortController();
  const read = mock(async () => {
    deadline.abort();
    throw new EnrollmentFailure("hub-unreachable", "The Hub did not answer");
  });
  await expect(
    untilHubRead(read, AbortSignal.timeout(100), deadline.signal),
  ).rejects.toThrow(new ProgramFailed("The Hub evidence read timed out"));
  expect(read).toHaveBeenCalledTimes(1);
});

test("an evidence subprocess cancelled by shutdown reports that shutdown", async () => {
  const cutoff = new AbortController();
  const read = mock(async () => {
    cutoff.abort("host-shutdown");
    throw new ProgramFailed("The forge process was cancelled");
  });
  await expect(untilHubRead(read, cutoff.signal)).rejects.toMatchObject({
    releaseReason: "host-shutdown",
  });
  expect(read).toHaveBeenCalledTimes(1);
});

test("a failed evidence read propagates unexpected errors unchanged", async () => {
  const error = new Error("Evidence reader failed");
  const read = mock(async () => {
    throw error;
  });
  await expect(untilHubRead(read, new AbortController().signal)).rejects.toBe(
    error,
  );
  expect(read).toHaveBeenCalledTimes(1);
});

test("evidence that the Hub refuses is not asked for again", async () => {
  const refusal = new HubRefusal("stale-revision", "No");
  const read = mock(async () => {
    throw refusal;
  });
  await expect(untilHubRead(read, new AbortController().signal)).rejects.toBe(
    refusal,
  );
  expect(read).toHaveBeenCalledTimes(1);
});

test("evidence is asked for again after an expired signature", async () => {
  const deadline = new AbortController();
  const read = mock(async () => {
    setTimeout(() => deadline.abort(), 10);
    throw new HubRefusal("signature-expired", "Too late");
  });
  await expect(
    untilHubRead(read, new AbortController().signal, deadline.signal),
  ).rejects.toThrow(new ProgramFailed("The Hub evidence read timed out"));
});

test("a refusal of evidence for a lease that has ended leaves its end as it is", async () => {
  const cutoff = new AbortController();
  const read = mock(async () => {
    cutoff.abort("work-stopped");
    throw new HubRefusal("stale-revision", "No");
  });
  await expect(untilHubRead(read, cutoff.signal)).rejects.toMatchObject({
    releaseReason: "stopped",
  });
});

test("a reserved pickup launch uses cutoff cleanup when its lease expires", async () => {
  const cutoff = new AbortController();
  const outcome = { state: "not-started", code: "reserved" };
  const retry = mock();
  const ask = async () => {
    cutoff.abort("lease-expired");
    return outcome;
  };
  await expect(
    untilRead(ask, cutoff.signal, undefined, retry),
  ).rejects.toBeInstanceOf(ReservationWaitEnded);
  expect(retry).not.toHaveBeenCalled();
});

test("a reserved pickup launch during shutdown keeps the ledger outcome", async () => {
  const outcome = { state: "not-started", code: "reserved" };
  const signal = AbortSignal.abort("host-shutdown");
  const retry = mock();
  await expect(
    untilRead(async () => outcome, signal, undefined, retry),
  ).resolves.toBe(outcome);
  expect(retry).not.toHaveBeenCalled();
});

/** A lease with a minute left, and what it makes of the Hub's `answer`. */
function leaseWith(answer: () => Promise<Renewal>) {
  let now = 0;
  const grant = { leaseId: "lease", endsAtMs: 60_000 } as unknown as Grant;
  const renew = mock(answer);
  const lease = keepLease(
    { renew },
    { now: () => now, sleep: async () => undefined },
    grant,
    () => undefined,
  );
  return { lease, renew, lapse: () => (now = 60_000) };
}

test.each([
  ["renewed", true],
  ["work-stopped", true],
  ["quarantine-active", true],
  ["grant-stale", true],
  ["incarnation-fenced", true],
  ["attempt-closed", false],
  ["lease-lost", false],
  ["lease-expired", false],
] as const)(
  "the Hub's answer %s says whether the attempt holds its issue: %s",
  async (status, isHeld) => {
    const { lease, renew } = leaseWith(async () => ({
      leaseId: "lease",
      status,
      endsAtMs: 60_000,
    }));
    await using _ended = lease;
    expect(await lease.holds()).toBe(isHeld);
    expect(lease.live()).toBe(isHeld);
    expect(renew).toHaveBeenCalledTimes(1);
  },
);

test.each([
  new EnrollmentFailure("hub-unreachable", "The Hub did not answer"),
  new HubRefusal("signature-expired", "The signature is too old"),
  new HubRefusal("credential-revoked", "The host was removed"),
  new HubRefusal("incarnation-fenced", "Another process took over"),
])(
  "the clock decides once the Hub says nothing of the lease, and it is not asked again: %s",
  async (error) => {
    const { lease, renew, lapse } = leaseWith(async () => {
      throw error;
    });
    await using _ended = lease;
    expect(await lease.holds()).toBe(true);
    expect(await lease.holds()).toBe(true);
    expect(renew).toHaveBeenCalledTimes(1);
    lapse();
    expect(await lease.holds()).toBe(false);
  },
);

/** A lease whose old end is 21 s away. The test answers each question itself,
 * in any order, and moves the clock. */
function leaseAnsweredByHand() {
  let now = 0;
  const asked: PromiseWithResolvers<Renewal>[] = [];
  const stop = mock();
  const lease = keepLease(
    {
      renew() {
        const question = Promise.withResolvers<Renewal>();
        asked.push(question);
        return question.promise;
      },
    },
    { now: () => now, sleep: async () => undefined },
    { leaseId: "lease", endsAtMs: 21_000 } as unknown as Grant,
    stop,
  );
  // Without a worker the old end stops nothing by itself.
  lease.workerEnded();
  return {
    ...{ lease, asked, stop },
    pass: (ms: number) => (now += ms),
    async answer(nth: number, change: Partial<Renewal>) {
      const renewal = { leaseId: "lease", status: "renewed", endsAtMs: now };
      asked[nth]?.resolve({ ...renewal, ...change } as Renewal);
      await settled();
    },
  };
}
/** Everything that waits for an answer has gone on. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

test.each([
  ["renewed", { status: "renewed" }, true],
  ["held by a person", { status: "work-stopped", stopReason: "hold" }, true],
  ["stopped", { status: "work-stopped", stopReason: "stop" }, false],
  ["out of date", { status: "grant-stale" }, false],
  ["in quarantine", { status: "quarantine-active" }, false],
] as const)(
  "a write that needs 20 s has them after a slow answer that the lease is %s: %#",
  async (_answer, change, hasTime) => {
    const { lease, answer, pass } = leaseAnsweredByHand();
    await using _ended = lease;
    expect(lease.live(20_000)).toBe(true);
    const holds = lease.holds();
    pass(1900);
    await answer(0, { ...change, endsAtMs: 300_000 });
    expect(await holds).toBe(true);
    expect(lease.live(20_000)).toBe(hasTime);
  },
);

test("an answer never makes the lease shorter", async () => {
  const { lease, answer } = leaseAnsweredByHand();
  await using _ended = lease;
  const holds = lease.holds();
  await answer(0, { endsAtMs: 10_000 });
  expect(await holds).toBe(true);
  expect(lease.live(20_000)).toBe(true);
});

test.each([
  ["renewed", { endsAtMs: 310_000 }, true],
  ["attempt-closed", { status: "attempt-closed" }, false],
  ["lease-expired", { status: "lease-expired" }, false],
] as const)(
  "the host's own renewal, answered %s first, wins over an older answer",
  async (_answer, change, isLonger) => {
    const { lease, asked, answer, pass } = leaseAnsweredByHand();
    await using _ended = lease;
    const holds = lease.holds();
    lease.renewNow();
    await settled();
    expect(asked).toHaveLength(2);
    await answer(1, change);
    await answer(0, { endsAtMs: 300_000 });
    await holds;
    pass(1900);
    expect(lease.live(20_000)).toBe(isLonger);
    // What the renewal said last stands: 300 s would be over by now.
    pass(300_000);
    expect(lease.live()).toBe(isLonger);
  },
);

test("an older answer adds no time once the Hub has refused the host itself", async () => {
  const { lease, asked, answer, pass, stop } = leaseAnsweredByHand();
  await using _ended = lease;
  const holds = lease.holds();
  lease.renewNow();
  await settled();
  asked[1]?.reject(new HubRefusal("credential-revoked", "The host is removed"));
  await settled();
  expect(stop).toHaveBeenCalledWith("lease-lost");
  await answer(0, { endsAtMs: 300_000 });
  await holds;
  pass(1900);
  expect(lease.live(20_000)).toBe(false);
});

test("the host's own renewal may be answered after a later question", async () => {
  const { lease, asked, answer, pass } = leaseAnsweredByHand();
  await using _ended = lease;
  lease.renewNow();
  await settled();
  const holds = lease.holds();
  expect(asked).toHaveLength(2);
  pass(1900);
  await answer(1, { endsAtMs: 301_000 });
  expect(await holds).toBe(true);
  await answer(0, { endsAtMs: 300_000 });
  expect(lease.live(20_000)).toBe(true);
});

test.each(["attempt-closed", "lease-lost", "lease-expired"] as const)(
  "once a question is answered %s, no older renewal gives the attempt its issue back",
  async (status) => {
    const { lease, answer } = leaseAnsweredByHand();
    await using _ended = lease;
    const first = lease.holds();
    await answer(0, { endsAtMs: 300_000 });
    expect(await first).toBe(true);
    // Asked before the release, and answered after the question that follows it.
    lease.renewNow();
    await settled();
    const second = lease.holds();
    await answer(2, { status });
    expect(await second).toBe(false);
    await answer(1, { endsAtMs: 400_000 });
    expect(lease.live()).toBe(false);
    expect(await lease.holds()).toBe(false);
    // A result is still published as the host's own renewal says.
    expect(lease.obstacle()).toBeUndefined();
  },
);

test.each(["attempt-closed", "lease-lost"] as const)(
  "the host's own renewal, answered %s, also ends an undo that has asked already",
  async (status) => {
    const { lease, answer } = leaseAnsweredByHand();
    await using _ended = lease;
    const holds = lease.holds();
    await answer(0, { endsAtMs: 300_000 });
    expect(await holds).toBe(true);
    lease.renewNow();
    await settled();
    await answer(1, { status });
    expect(lease.live()).toBe(false);
  },
);
