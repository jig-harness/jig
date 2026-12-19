import { describe, expect, test } from "bun:test";
import { initialRecord } from "../../core/breaker.ts";
import { createMemoryBreakerStore } from "../memory-breaker-store.ts";
import { createMemoryBudget } from "../memory-budget.ts";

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
  const attempt = { key: "tracker-read", kind: "call", cost: 2 } as const;

  test("charges each reservation when made", async () => {
    const budget = createMemoryBudget({ capacity: 5 });
    await budget.reserve(attempt);
    await budget.reserve({ ...attempt, kind: "probe" });
    expect(budget.charged()).toBe(4);
    expect(budget.ledger().map((entry) => entry.kind)).toEqual([
      "call",
      "probe",
    ]);
  });

  test("refuses what the capacity cannot hold, naming its reset", async () => {
    const budget = createMemoryBudget({ capacity: 3, resetAtMs: 123 });
    await budget.reserve(attempt);
    const refused = await budget.reserve(attempt);
    expect(refused.ok ? "" : refused.failure).toEqual({
      code: "budget-exhausted",
      resetAtMs: 123,
    });
    expect(budget.charged()).toBe(2);
  });

  test("a sent settlement keeps the charge once, however often it is reported", async () => {
    const budget = createMemoryBudget({ capacity: 5 });
    const reserved = await budget.reserve(attempt);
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
    const reserved = await budget.reserve(attempt);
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
