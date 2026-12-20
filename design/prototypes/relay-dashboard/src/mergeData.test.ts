import { expect, test } from "bun:test";
import {
  candidates,
  ready,
  assess,
  rank,
  reordered,
  sensitiveLines,
} from "./mergeData";

const rows = candidates(ready);
test("higher priority wins before dependent pickups, unique flagged lines and total size", () => {
  expect(
    [...rows]
      .reverse()
      .sort(rank)
      .map((r) => r.issue),
  ).toEqual([83, 88, 42, 87, 89]);
  const a = rows[0],
    b = { ...rows[1], priority: a.priority, blocked: a.blocked.slice(0, 1) };
  expect(rank({ ...a, blocked: [] }, b)).toBeGreaterThan(0);
  expect(rank({ ...a, blocked: b.blocked }, b)).toBeLessThan(0);
  expect(
    rank({ ...a, blocked: b.blocked, sensitive: b.sensitive }, b),
  ).toBeLessThan(0);
  expect(
    rank({ ...a, blocked: b.blocked, sensitive: null }, b),
  ).toBeGreaterThan(0);
  expect(
    sensitiveLines([{ name: "a", areas: ["x", "y"], loc: 12 }], ["x", "y"]),
  ).toBe(12);
});
test("proof expires when head or live readiness changes", () => {
  expect(candidates([{ ...ready[0], revision: "moved" }])).toHaveLength(0);
  expect(candidates([{ ...ready[0], state: "Stale" }])).toHaveLength(0);
});
test("holds differ from possible overlap and all same-target changes need rechecking", () => {
  const view = assess(rows[0], rows);
  expect(view.blocked.map((h) => h.issue)).toEqual([97, 98, 99]);
  expect(view.overlaps.map((r) => r.issue)).toEqual([88]);
  expect(view.recheck.map((r) => r.issue)).toEqual([88, 42]);
  expect(view.stillReady.map((r) => r.issue)).toEqual([87, 89]);
});
test("picking a different first change never mutates the input", () => {
  const original = rows.map((r) => r.issue);
  expect(reordered(original, 88)).toEqual([88, 83, 42, 87, 89]);
  expect(original[0]).toBe(83);
});
test("missing classifications stay distinct from measured zero", () => {
  const studio = rows.filter((r) => r.repo === "studio");
  expect(studio.map((r) => r.sensitive)).toEqual([null, null]);
  expect(rows.find((r) => r.issue === 42)?.sensitive).toBe(0);
  expect(
    rank(
      { ...studio[0], priority: "Unknown" },
      { ...studio[0], priority: "Unset" },
    ),
  ).toBe(0);
  expect(rows.map((r) => r.issue)).toEqual(
    [...rows].sort(rank).map((r) => r.issue),
  );
});
