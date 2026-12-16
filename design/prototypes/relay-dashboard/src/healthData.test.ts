import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Health from "./Health";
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
test("capacity slot gaps follow host boundaries", () => {
  const page = (scope: "All" | "Elm") =>
    renderToStaticMarkup(
      createElement(Health, {
        items: [],
        scope,
        setScope: () => undefined,
        selected: undefined,
        order: [],
        setOrder: () => undefined,
      }),
    );
  const all = page("All");
  const elm = page("Elm");
  expect(all.match(/group-start/g)).toHaveLength(1);
  expect(elm.match(/group-start/g)).toBeNull();
});
