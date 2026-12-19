import { describe, expect, test } from "bun:test";
import { initialRecord } from "../../core/breaker.ts";
import { type HubClock, createTimeTrust } from "../../core/clock.ts";
import type { AttemptRequest } from "../../core/outbound-budget.ts";
import { createMemoryBreakerStore } from "../memory-breaker-store.ts";
import { createMemoryBudget } from "../memory-budget.ts";

function clockAt(time: { wall: number; mono: number }): HubClock {
  return {
    wallMs: () => time.wall,
    monotonicMs: () => time.mono,
    sleep: () => new Promise(() => undefined),
    sample: () => 0,
  };
}

function trustAt(clock: HubClock) {
  return createTimeTrust(clock, { acceptedSkewMs: 1_000, settleMs: 30_000 });
}

describe("memory breaker store", () => {
  test("a key never written is closed in the store's recovery epoch", async () => {
    const store = createMemoryBreakerStore({ recoveryEpoch: 4 });
    const read = await store.read("tracker-read");
    expect(read.ok && read.value).toEqual(initialRecord("tracker-read", 4));
  });

  test("a decision sees the latest record and each write takes the next revision", async () => {
    const store = createMemoryBreakerStore({ recoveryEpoch: 1 });
    const revisions: number[] = [];
    for (let write = 0; write < 3; write += 1)
      await store.transact("k", (current) => {
        revisions.push(current.revision);
        return {
          next: { ...current, failures: current.failures + 1 },
          answer: null,
        };
      });
    expect(revisions).toEqual([0, 1, 2]);
    const read = await store.read("k");
    expect(read.ok && read.value).toMatchObject({ revision: 3, failures: 3 });
  });

  test("a decision that returns no record writes nothing", async () => {
    const store = createMemoryBreakerStore({ recoveryEpoch: 1 });
    const answer = await store.transact("k", () => ({
      next: null,
      answer: "unchanged",
    }));
    expect(answer.ok && answer.value).toBe("unchanged");
    const read = await store.read("k");
    expect(read.ok && read.value.revision).toBe(0);
  });

  test("a decision cannot write another key's record or pick its own revision", async () => {
    const store = createMemoryBreakerStore({ recoveryEpoch: 1 });
    await store.transact("k", (current) => ({
      next: { ...current, key: "other", revision: 99 },
      answer: null,
    }));
    const read = await store.read("k");
    expect(read.ok && read.value).toMatchObject({ key: "k", revision: 1 });
  });
});

describe("memory budget", () => {
  let nextAttempt = 0;
  const attempt = (cost = 2): AttemptRequest => {
    nextAttempt += 1;
    return {
      requestId: `attempt-${nextAttempt}`,
      key: "tracker-read",
      kind: "call",
      cost,
    };
  };

  test("charges each reservation when made", async () => {
    const budget = createMemoryBudget({ capacity: 5 });
    await budget.reserve(attempt());
    await budget.reserve({ ...attempt(), kind: "probe" });
    expect(budget.charged()).toBe(4);
    expect(budget.ledger().map((entry) => entry.kind)).toEqual([
      "call",
      "probe",
    ]);
  });

  test("refuses what the capacity cannot hold, naming its reset", async () => {
    const time = { wall: 1_000, mono: 1_000 };
    const clock = clockAt(time);
    const budget = createMemoryBudget({
      capacity: 3,
      resetAtMs: 1_123,
      clock,
      trust: trustAt(clock),
    });
    await budget.reserve(attempt());
    const refused = await budget.reserve(attempt());
    expect(refused.ok ? "" : refused.failure).toEqual({
      code: "budget-exhausted",
      resetAtMs: 1_123,
    });
    expect(budget.charged()).toBe(2);
  });

  test("a reset the budget names refills the balance once trusted wall time arrives", async () => {
    const time = { wall: 1_000, mono: 1_000 };
    const clock = clockAt(time);
    const budget = createMemoryBudget({
      capacity: 2,
      resetAtMs: 1_100,
      clock,
      trust: trustAt(clock),
    });
    const first = await budget.reserve(attempt());
    expect(first.ok).toBe(true);
    if (first.ok) await budget.settle(first.value.id, { sent: true });
    const refused = await budget.reserve(attempt());
    expect(refused.ok ? "" : refused.failure).toEqual({
      code: "budget-exhausted",
      resetAtMs: 1_100,
    });
    time.wall = 1_100;
    time.mono = 1_100;
    expect((await budget.reserve(attempt())).ok).toBe(true);
    expect(budget.charged()).toBe(2);
    // The next window has no known reset, so a later refusal names none.
    const later = await budget.reserve(attempt());
    expect(later.ok ? "" : later.failure).toEqual({
      code: "budget-exhausted",
      resetAtMs: null,
    });
  });

  test("a refill keeps an outstanding reservation charged against the new window", async () => {
    const time = { wall: 1_000, mono: 1_000 };
    const clock = clockAt(time);
    const budget = createMemoryBudget({
      capacity: 1,
      resetAtMs: 1_100,
      clock,
      trust: trustAt(clock),
    });
    const first = await budget.reserve(attempt(1));
    expect(first.ok).toBe(true);
    time.wall = 1_100;
    time.mono = 1_100;
    const second = await budget.reserve(attempt(1));
    expect(second.ok ? "" : second.failure).toEqual({
      code: "budget-exhausted",
      resetAtMs: null,
    });
    expect(budget.charged()).toBe(1);
    if (first.ok) await budget.settle(first.value.id, { sent: true });
    expect(budget.charged()).toBe(1);
  });

  test("a refund after a refill releases the new window's capacity", async () => {
    const time = { wall: 1_000, mono: 1_000 };
    const clock = clockAt(time);
    const budget = createMemoryBudget({
      capacity: 1,
      resetAtMs: 1_100,
      clock,
      trust: trustAt(clock),
    });
    const first = await budget.reserve(attempt(1));
    expect(first.ok).toBe(true);
    time.wall = 1_100;
    time.mono = 1_100;
    if (first.ok) await budget.settle(first.value.id, { sent: false });
    expect(budget.charged()).toBe(0);
    expect((await budget.reserve(attempt(1))).ok).toBe(true);
  });

  test("does not clear the balance on an invalid reading or an unexplained forward step", async () => {
    const time = { wall: 1_000, mono: 1_000 };
    const clock = clockAt(time);
    const budget = createMemoryBudget({
      capacity: 2,
      resetAtMs: 1_100,
      clock,
      trust: trustAt(clock),
    });
    expect((await budget.reserve(attempt())).ok).toBe(true);
    time.wall = Number.NaN;
    const invalid = await budget.reserve(attempt());
    expect(invalid.ok ? "" : invalid.failure).toEqual({
      code: "budget-exhausted",
      resetAtMs: 1_100,
    });
    time.wall = 1_765_900_000_000;
    const stepped = await budget.reserve(attempt());
    expect(stepped.ok ? "" : stepped.failure).toEqual({
      code: "budget-exhausted",
      resetAtMs: 1_100,
    });
    expect(budget.charged()).toBe(2);
  });

  test("does not advertise a reset it has no clock or trust to observe", async () => {
    const clockOnly = createMemoryBudget({ capacity: 2, resetAtMs: 123 });
    expect((await clockOnly.reserve(attempt())).ok).toBe(true);
    const refused = await clockOnly.reserve(attempt());
    expect(refused.ok ? "" : refused.failure).toEqual({
      code: "budget-exhausted",
      resetAtMs: null,
    });
  });

  test("refuses every reservation when capacity is not a usable number", async () => {
    for (const capacity of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      const budget = createMemoryBudget({ capacity });
      const refused = await budget.reserve(attempt(1));
      expect(refused.ok ? "" : refused.failure).toEqual({
        code: "budget-unavailable",
        resetAtMs: null,
      });
      expect(budget.charged()).toBe(0);
      expect(budget.ledger()).toHaveLength(0);
    }
  });

  test("keeps only a bounded record of settled reservations and a running balance", async () => {
    const budget = createMemoryBudget({
      capacity: 10,
      maxRetainedReservations: 2,
    });
    for (let index = 0; index < 4; index += 1) {
      const reserved = await budget.reserve(attempt());
      if (!reserved.ok) throw new Error("the fixture budget must reserve");
      await budget.settle(reserved.value.id, { sent: true });
    }
    expect(budget.charged()).toBe(8);
    expect(budget.ledger()).toHaveLength(2);
    expect(budget.ledger().map((entry) => entry.id)).toEqual([
      "reservation-3",
      "reservation-4",
    ]);
    const evicted = await budget.settle("reservation-1", { sent: true });
    expect(evicted.ok ? "" : evicted.failure.code).toBe("reservation-unknown");
    const kept = await budget.settle("reservation-3", { sent: true });
    expect(kept.ok && kept.value.firstSettlement).toBe(false);
    expect(budget.charged()).toBe(8);
  });

  test("settles by the caller's request identity, not another identical attempt", async () => {
    const budget = createMemoryBudget({ capacity: 4 });
    const firstRequest = attempt(2);
    const secondRequest = attempt(2);
    const first = await budget.reserve(firstRequest);
    const second = await budget.reserve(secondRequest);
    expect(first.ok && second.ok).toBe(true);
    const settled = await budget.settleRequest(firstRequest, {
      sent: false,
    });
    expect(settled.ok && settled.value.firstSettlement).toBe(true);
    expect(budget.charged()).toBe(2);
    expect(budget.ledger().map((entry) => entry.state)).toEqual([
      "refunded",
      "reserved",
    ]);
    const again = await budget.settleRequest(firstRequest, {
      sent: false,
    });
    expect(again.ok && again.value.firstSettlement).toBe(false);
    const missing = await budget.settleRequest(
      { ...firstRequest, requestId: "missing" },
      { sent: false },
    );
    expect(missing.ok ? "" : missing.failure.code).toBe("reservation-unknown");
  });

  test("an unretained request is unknown until its late reserve arrives", async () => {
    const budget = createMemoryBudget({ capacity: 1 });
    const request = attempt(1);
    const early = await budget.settleRequest(request, {
      sent: false,
    });
    expect(early.ok ? "" : early.failure.code).toBe("reservation-unknown");
    const again = await budget.settleRequest(request, {
      sent: false,
    });
    expect(again.ok ? "" : again.failure.code).toBe("reservation-unknown");
    expect(budget.charged()).toBe(0);
    expect(budget.ledger()).toHaveLength(0);
    const late = await budget.reserve(request);
    expect(late.ok).toBe(true);
    expect(budget.charged()).toBe(1);
    const settled = await budget.settleRequest(request, { sent: false });
    expect(settled.ok && settled.value.firstSettlement).toBe(true);
    expect(budget.charged()).toBe(0);
    const repeated = await budget.settleRequest(request, { sent: false });
    expect(repeated.ok && repeated.value.firstSettlement).toBe(false);
  });

  test("an unknown settlement keeps no record and is not capped by the retained bound", async () => {
    const budget = createMemoryBudget({
      capacity: 4,
      maxRetainedReservations: 2,
    });
    const first = attempt(1);
    const second = attempt(1);
    const third = attempt(1);
    for (const request of [first, second, third]) {
      const early = await budget.settleRequest(request, { sent: false });
      expect(early.ok ? "" : early.failure.code).toBe("reservation-unknown");
    }
    const again = await budget.settleRequest(first, { sent: false });
    expect(again.ok ? "" : again.failure.code).toBe("reservation-unknown");
    expect(budget.charged()).toBe(0);
    expect(budget.ledger()).toHaveLength(0);
    expect((await budget.reserve(first)).ok).toBe(true);
    expect(budget.charged()).toBe(1);
  });

  test("a sent settlement of an unretained request is unknown until its reserve arrives", async () => {
    const budget = createMemoryBudget({ capacity: 2 });
    const first = attempt(1);
    const early = await budget.settleRequest(first, { sent: true });
    expect(early.ok ? "" : early.failure.code).toBe("reservation-unknown");
    expect(budget.charged()).toBe(0);
    const late = await budget.reserve(first);
    expect(late.ok).toBe(true);
    expect(budget.charged()).toBe(1);
    const settled = await budget.settleRequest(first, { sent: true });
    expect(settled.ok && settled.value.firstSettlement).toBe(true);
    expect(budget.charged()).toBe(1);
    const again = await budget.settleRequest(first, {
      sent: false,
    });
    expect(again.ok && again.value.firstSettlement).toBe(false);
    expect(budget.charged()).toBe(1);
  });

  test("replaying a sent settlement for a retained reservation charges once", async () => {
    const budget = createMemoryBudget({ capacity: 1 });
    const sent = attempt(1);
    expect((await budget.reserve(sent)).ok).toBe(true);
    expect(budget.charged()).toBe(1);
    const exhausted = await budget.reserve(attempt(1));
    expect(exhausted.ok ? "" : exhausted.failure.code).toBe("budget-exhausted");
    const first = await budget.settleRequest(sent, { sent: true });
    expect(first.ok && first.value.firstSettlement).toBe(true);
    const again = await budget.settleRequest(sent, { sent: true });
    expect(again.ok && again.value.firstSettlement).toBe(false);
    expect(budget.charged()).toBe(1);
  });

  test("an unretained sent settlement never charges when the budget is already full", async () => {
    const budget = createMemoryBudget({ capacity: 1 });
    expect((await budget.reserve(attempt(1))).ok).toBe(true);
    const sent = attempt(1);
    const early = await budget.settleRequest(sent, { sent: true });
    expect(early.ok ? "" : early.failure.code).toBe("reservation-unknown");
    expect(budget.charged()).toBe(1);
    const late = await budget.reserve(sent);
    expect(late.ok ? "" : late.failure.code).toBe("budget-exhausted");
    expect(budget.charged()).toBe(1);
  });

  test("an unretained unsent settlement leaves its late reserve to the capacity check", async () => {
    const budget = createMemoryBudget({ capacity: 1 });
    const unsent = attempt(1);
    const early = await budget.settleRequest(unsent, { sent: false });
    expect(early.ok ? "" : early.failure.code).toBe("reservation-unknown");
    expect((await budget.reserve(attempt(1))).ok).toBe(true);
    const refused = await budget.reserve(unsent);
    expect(refused.ok ? "" : refused.failure.code).toBe("budget-exhausted");
    expect(budget.charged()).toBe(1);
  });

  test("an evicted settled request is unknown, not a new early settlement", async () => {
    const budget = createMemoryBudget({
      capacity: 4,
      maxRetainedReservations: 2,
    });
    const first = attempt(1);
    const reserved = await budget.reserve(first);
    if (!reserved.ok) throw new Error("the fixture budget must reserve");
    await budget.settle(reserved.value.id, { sent: true });
    for (let index = 0; index < 2; index += 1) {
      const next = await budget.reserve(attempt(1));
      if (!next.ok) throw new Error("the fixture budget must reserve");
      await budget.settle(next.value.id, { sent: true });
    }
    const settled = await budget.settleRequest(first, {
      sent: false,
    });
    expect(settled.ok ? "" : settled.failure.code).toBe("reservation-unknown");
    const before = budget.charged();
    const again = await budget.reserve(first);
    expect(again.ok).toBe(true);
    expect(budget.charged()).toBe(before + 1);
  });

  test("keeps an evicted request identity unknown as the ledger turns over", async () => {
    const budget = createMemoryBudget({
      capacity: 8,
      maxRetainedReservations: 2,
    });
    const first = attempt(1);
    const reserved = await budget.reserve(first);
    if (!reserved.ok) throw new Error("the fixture budget must reserve");
    await budget.settle(reserved.value.id, { sent: true });
    for (let index = 0; index < 2; index += 1) {
      const next = await budget.reserve(attempt(1));
      if (!next.ok) throw new Error("the fixture budget must reserve");
      await budget.settle(next.value.id, { sent: true });
    }
    expect(budget.ledger().length).toBeLessThanOrEqual(2);
    const settled = await budget.settleRequest(first, {
      sent: false,
    });
    expect(settled.ok ? "" : settled.failure.code).toBe("reservation-unknown");
    const before = budget.charged();
    const again = await budget.reserve(first);
    expect(again.ok).toBe(true);
    expect(budget.charged()).toBe(before + 1);
  });

  test("forgets an evicted request identity once the bounded record turns over", async () => {
    const budget = createMemoryBudget({
      capacity: 8,
      maxRetainedReservations: 2,
    });
    const first = attempt(1);
    const reserved = await budget.reserve(first);
    if (!reserved.ok) throw new Error("the fixture budget must reserve");
    await budget.settle(reserved.value.id, { sent: true });
    for (let index = 0; index < 4; index += 1) {
      const next = await budget.reserve(attempt(1));
      if (!next.ok) throw new Error("the fixture budget must reserve");
      await budget.settle(next.value.id, { sent: true });
    }
    const settled = await budget.settleRequest(first, { sent: false });
    expect(settled.ok ? "" : settled.failure.code).toBe("reservation-unknown");
    const before = budget.charged();
    const late = await budget.reserve(first);
    expect(late.ok).toBe(true);
    expect(budget.charged()).toBe(before + 1);
  });

  test("trims settled reservations that were reserved together", async () => {
    const budget = createMemoryBudget({
      capacity: 10,
      maxRetainedReservations: 2,
    });
    for (let round = 0; round < 2; round += 1) {
      const reserved: string[] = [];
      for (let index = 0; index < 2; index += 1) {
        const result = await budget.reserve(attempt(1));
        if (!result.ok) throw new Error("the fixture budget must reserve");
        reserved.push(result.value.id);
      }
      for (const id of reserved) await budget.settle(id, { sent: true });
    }
    expect(budget.ledger().length).toBeLessThanOrEqual(2);
    expect(budget.charged()).toBe(4);
  });

  test("never evicts a waiting reservation and refuses a reserve beyond the bound", async () => {
    const budget = createMemoryBudget({
      capacity: 10,
      maxRetainedReservations: 2,
    });
    const reserved: string[] = [];
    for (const request of [attempt(1), attempt(0)]) {
      const result = await budget.reserve(request);
      if (!result.ok) throw new Error("the fixture budget must reserve");
      reserved.push(result.value.id);
    }
    const refused = await budget.reserve(attempt(0));
    expect(refused.ok ? "" : refused.failure.code).toBe("budget-unavailable");
    expect(budget.ledger().map((entry) => entry.id)).toEqual(reserved);
    for (const id of reserved) {
      const settled = await budget.settle(id, { sent: false });
      expect(settled.ok && settled.value.firstSettlement).toBe(true);
    }
    expect(budget.charged()).toBe(0);
    expect((await budget.reserve(attempt(0))).ok).toBe(true);
    expect(budget.ledger().length).toBeLessThanOrEqual(2);
  });

  test("a zero-cost reserve keeps an earlier waiting reservation settleable", async () => {
    const budget = createMemoryBudget({
      capacity: 10,
      maxRetainedReservations: 1,
    });
    const charged = attempt(2);
    expect((await budget.reserve(charged)).ok).toBe(true);
    const zero = await budget.reserve(attempt(0));
    expect(zero.ok ? "" : zero.failure.code).toBe("budget-unavailable");
    const settled = await budget.settleRequest(charged, { sent: true });
    expect(settled.ok && settled.value.firstSettlement).toBe(true);
    expect(budget.charged()).toBe(2);
  });

  test("ignores a named reset that is not a safe integer", async () => {
    const time = { wall: 1_000, mono: 1_000 };
    const clock = clockAt(time);
    const budget = createMemoryBudget({
      capacity: 1,
      resetAtMs: Number.NaN,
      clock,
      trust: trustAt(clock),
    });
    const first = await budget.reserve(attempt(1));
    if (!first.ok) throw new Error("the fixture budget must reserve");
    await budget.settle(first.value.id, { sent: true });
    time.wall = 1_100;
    time.mono = 1_100;
    expect(budget.charged()).toBe(1);
    const refused = await budget.reserve(attempt(1));
    expect(refused.ok ? null : refused.failure).toMatchObject({
      code: "budget-exhausted",
      resetAtMs: null,
    });
  });

  test("a sent settlement keeps the charge once, however often it is reported", async () => {
    const budget = createMemoryBudget({ capacity: 5 });
    const reserved = await budget.reserve(attempt());
    const id = reserved.ok ? reserved.value.id : "";
    const first = await budget.settle(id, { sent: true });
    const second = await budget.settle(id, { sent: true });
    const third = await budget.settle(id, { sent: false });
    expect(
      [first, second, third].map(
        (result) => result.ok && result.value.firstSettlement,
      ),
    ).toEqual([true, false, false]);
    expect(budget.charged()).toBe(2);
    expect(budget.ledger()[0]?.state).toBe("sent");
  });

  test("an unsent settlement refunds once and a later sent report cannot charge it again", async () => {
    const budget = createMemoryBudget({ capacity: 5 });
    const reserved = await budget.reserve(attempt());
    const id = reserved.ok ? reserved.value.id : "";
    await budget.settle(id, { sent: false });
    await budget.settle(id, { sent: true });
    expect(budget.charged()).toBe(0);
  });

  test("an unknown reservation is a failure value", async () => {
    const budget = createMemoryBudget({ capacity: 5 });
    const result = await budget.settle("missing", { sent: true });
    expect(result.ok ? "" : result.failure.code).toBe("reservation-unknown");
  });
});
