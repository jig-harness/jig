import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Health from "./Health";
import { capacitySlots, healthData, median } from "./healthData";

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
  const gaps = (slots: number[]) =>
    capacitySlots(
      slots.map((n, i) => ({
        host: (["Cedar", "Elm", "Pine"] as const)[i],
        busy: 1,
        slots: n,
      })),
    ).flatMap((slot, i) => (slot.groupStart ? [i] : []));
  expect(gaps([2, 5, 1])).toEqual([2, 7]);
  expect(gaps([8, 1])).toEqual([8]);
  expect(gaps([9])).toEqual([]);

  const rendered = (scope: "All" | "Elm") =>
    [
      ...renderToStaticMarkup(
        createElement(Health, {
          items: [],
          scope,
          setScope: () => undefined,
          selected: undefined,
          order: [],
          setOrder: () => undefined,
        }),
      )
        .split('<div class="fh-meter">')[1]
        .split("</div>")[0]
        .matchAll(/<i class="([^"]*)"/g),
    ].flatMap((m, i) => (m[1].includes("group-start") ? [i] : []));
  expect(rendered("All")).toEqual([healthData("Cedar", 7).slots ?? -1]);
  expect(rendered("Elm")).toEqual([]);
});
