import { expect, test } from "bun:test";
import { checkNote } from "./ready-check-note.ts";

const failed = (name: string) => ({ name, status: "failed" });
const note = (...args: Parameters<typeof checkNote>) => checkNote(...args)?.[0];

test("clean and running optional checks leave no note", () => {
  expect(note(undefined)).toBeUndefined();
  expect(note([])).toBeUndefined();
  expect(note([{ name: "lint", status: "passed" }], "CLEAN")).toBeUndefined();
  expect(note([{ name: "e2e", state: "pending" }], "UNSTABLE")).toBeUndefined();
});

test("one failure is named and up to three names illustrate the total", () => {
  expect(note([{ name: "lint", state: "failure" }])).toBe(
    "1 non-required check failed: lint.",
  );
  expect(note(["lint", "bench", "docs", "e2e", "spell"].map(failed))).toBe(
    "5 non-required checks failed: lint, bench, docs.",
  );
});

test("counts distinct names that only differ beyond the display limit", () => {
  const prefix = "x".repeat(39);
  expect(note([failed(`${prefix} A`), failed(`${prefix} B`)])).toBe(
    `2 non-required checks failed: ${prefix}…, ${prefix}….`,
  );
});

test("counts an unnamed failed check alongside a named one", () => {
  const unknown = "1 non-required check failed: name unknown.";
  expect(note(undefined, "UNSTABLE")).toBe(unknown);
  expect(note([], "UNSTABLE")).toBe(unknown);
  expect(note([failed("   ")])).toBe(unknown);
  expect(note([failed("lint"), failed("  ")])).toBe(
    "2 non-required checks failed: lint, name unknown.",
  );
});

test("a name can have ten thousand spaces without using the reason budget", () => {
  expect(note([failed(`lint${" ".repeat(10_000)}docs`)])).toBe(
    "1 non-required check failed: lint docs.",
  );
  expect(note([failed(`  ci / ${"😀".repeat(60)}\njob  `)])).toBe(
    `1 non-required check failed: ci / ${"😀".repeat(34)}….`,
  );
});
