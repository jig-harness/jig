import { expect, test } from "bun:test";
import { type SearchEntry, search } from "./search.ts";

const entry = (kind: string, label: string, key = ""): SearchEntry => ({
  kind,
  label,
  sub: "",
  href: `/${label}/`,
  key,
});
const entries = [
  entry("Term", "review", ""),
  entry("Skill", "review", ""),
  entry("Page", "The line", "stations review merge"),
  entry("Module", "PR lifecycle & review", "m7"),
];
const labels = (q: string, limit?: number) =>
  search(entries, q, limit).map((e) => `${e.kind} ${e.label}`);

test("puts an exact name first, then names that hold the word, then pages about it", () => {
  expect(labels("Review")).toEqual([
    "Skill review",
    "Term review",
    "Module PR lifecycle & review",
    "Page The line",
  ]);
});

test("needs every word, found in the name or the keywords", () => {
  expect(labels("line merge")).toEqual(["Page The line"]);
  expect(labels("line nothing")).toEqual([]);
});

test("answers an empty query with nothing, and stops at the limit", () => {
  expect(labels("  ")).toEqual([]);
  expect(labels("review", 2)).toHaveLength(2);
});
