import { describe, expect, test } from "bun:test";
import { shownAt } from "./stepped.ts";

describe("shownAt", () => {
  test("a part appears at its step and stays", () => {
    expect([1, 2, 3].map((step) => shownAt({ from: "2" }, step))).toEqual([
      { shown: false, now: false },
      { shown: true, now: true },
      { shown: true, now: false },
    ]);
  });

  test("a part with an end is gone after it", () => {
    const part = { from: "1", until: "2" };
    expect([1, 2, 3].map((step) => shownAt(part, step).shown)).toEqual([
      true,
      true,
      false,
    ]);
  });
});
