import { expect, test } from "bun:test";
import { createHarness } from "../../core/__tests__/harness.ts";
import { createWindowBudget } from "../window-budget.ts";

const HOUR_MS = 3_600_000;

function open(perHour: Record<string, number>) {
  const { clock, trust } = createHarness();
  const budget = createWindowBudget({ clock, trust, perHour });
  let requests = 0;
  const reserve = (key: string) => {
    requests += 1;
    return budget.reserve({
      key,
      kind: "call",
      cost: 1,
      requestId: `request-${requests}`,
    });
  };
  return { clock, budget, reserve };
}

test("each key has its own requests in every hour", async () => {
  const { clock, reserve } = open({ forge: 2, tracker: 1 });
  for (let hour = 0; hour < 3; hour += 1) {
    expect([
      (await reserve("forge")).ok,
      (await reserve("forge")).ok,
      (await reserve("tracker")).ok,
    ]).toEqual([true, true, true]);
    for (const key of ["forge", "tracker", "unnamed"])
      expect(await reserve(key)).toMatchObject({
        ok: false,
        failure: { code: "budget-exhausted" },
      });
    await clock.advance(HOUR_MS);
  }
});

test("a clock that steps opens no hour again, and none before its time is trusted", async () => {
  const { clock, reserve } = open({ forge: 1 });
  expect((await reserve("forge")).ok).toBe(true);
  clock.stepWall(-HOUR_MS);
  expect((await reserve("forge")).ok).toBe(false);
  clock.stepWall(2 * HOUR_MS);
  expect((await reserve("forge")).ok).toBe(false);
  // The step is trusted once the clock has run on without another.
  await clock.advance(5 * 60_000);
  expect((await reserve("forge")).ok).toBe(true);
  clock.stepWall(-HOUR_MS);
  expect((await reserve("forge")).ok).toBe(false);
});

test("a request settles in the hour it was reserved in", async () => {
  const { clock, budget, reserve } = open({ "forge reads": 1 });
  const reserved = await reserve("forge reads");
  if (!reserved.ok) throw new Error("the first request of the hour is free");
  expect(await budget.settle(reserved.value.id, { sent: false })).toMatchObject(
    { ok: true, value: { firstSettlement: true } },
  );
  // Nothing left the process, so the request may be made after all.
  const again = await reserve("forge reads");
  if (!again.ok) throw new Error("a request that was not sent is not charged");
  await clock.advance(HOUR_MS);
  expect((await reserve("forge reads")).ok).toBe(true);
  expect(await budget.settle(again.value.id, { sent: true })).toMatchObject({
    ok: true,
  });
  expect(await budget.settle("0 forge 1", { sent: true })).toMatchObject({
    ok: false,
    failure: { code: "reservation-unknown" },
  });
});

test("reports each spent source once with its next hour", async () => {
  const { clock, trust } = createHarness();
  const waits: unknown[] = [];
  const budget = createWindowBudget({
    clock,
    trust,
    perHour: { "github-reads": 1 },
    onExhausted: (wait) => waits.push(wait),
  });
  const firstReset = (Math.floor(clock.wallMs() / HOUR_MS) + 1) * HOUR_MS;
  for (let hour = 0; hour < 2; hour++) {
    for (let call = 0; call < 4; call++) {
      const result = await budget.reserve({
        key: "github-reads",
        kind: "call",
        cost: 1,
        requestId: `read-${hour}-${call}`,
      });
      expect(result.ok).toBe(call === 0);
    }
    await clock.advance(HOUR_MS);
  }
  expect(waits).toEqual([
    { source: "github-reads", retryAtMs: firstReset },
    { source: "github-reads", retryAtMs: firstReset + HOUR_MS },
  ]);
});
