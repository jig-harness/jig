import { describe, expect, test } from "bun:test";
import { shownAt, stepAfter } from "./stepped.ts";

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

describe("stepAfter", () => {
  test("the arrows walk and stop at both ends", () => {
    expect(stepAfter("ArrowRight", 1, 3)).toBe(2);
    expect(stepAfter("ArrowRight", 3, 3)).toBe(3);
    expect(stepAfter("ArrowLeft", 1, 3)).toBe(1);
    expect(stepAfter("Home", 3, 3)).toBe(1);
    expect(stepAfter("End", 1, 3)).toBe(3);
  });

  test("any other key is left to the page", () => {
    expect(stepAfter("ArrowDown", 1, 3)).toBeUndefined();
  });
});
