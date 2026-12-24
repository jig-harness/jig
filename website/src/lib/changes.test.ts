import { expect, test } from "bun:test";
import { CHANGES } from "./changes.ts";
import { LANES } from "./scene.ts";

test("every mark on a road has its words, and no words lack a mark", () => {
  for (const c of CHANGES) {
    const road = LANES[c.state];
    const marks = road.stops.length + (road.end === "question" ? 1 : 0);
    expect({ change: c.id, words: c.marks.length }).toEqual({
      change: c.id,
      words: marks,
    });
  }
});

test("no two changes share an id or a name", () => {
  expect(new Set(CHANGES.map((c) => c.id)).size).toBe(CHANGES.length);
  expect(new Set(CHANGES.map((c) => c.name)).size).toBe(CHANGES.length);
});
