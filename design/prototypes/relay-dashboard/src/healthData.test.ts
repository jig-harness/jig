import { expect, test } from "bun:test";
import { healthData, median } from "./healthData";

test("the aggregate ignores stale capacity without losing the last known history", () => {
  const full = healthData("All", 7),
    last = healthData("Pine", 7);
  expect(full.included.map((x) => x.host)).toEqual(["Cedar", "Elm"]);
  expect([full.busy, full.slots]).toEqual([6, 10]);
  expect([last.busy, last.slots]).toEqual([null, null]);
  expect(last.total).toBeGreaterThan(0);
});
test("cycle time combines individual observations across hosts", () => {
  for (const period of [7, 14] as const) {
    const combined = healthData("All", period);
    const batches = [healthData("Cedar", period), healthData("Elm", period)];
    expect(combined.total).toBe(batches[0].total + batches[1].total);
    expect(combined.cycle).toBe(
      median(batches.flatMap((h) => h.series.flatMap((s) => s.records))),
    );
    expect(combined.series).toHaveLength(period);
  }
});
