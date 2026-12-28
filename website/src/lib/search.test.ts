import { expect, test } from "bun:test";
import {
  isSearchIndex,
  movedTo,
  opensSearch,
  type SearchEntry,
  search,
  searchStatus,
} from "./search.ts";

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

test("the status line says what to type, what the keys do, or that nothing matched", () => {
  expect(searchStatus(false, "x", 0)).toContain("did not load");
  expect(searchStatus(true, "  ", 0)).toStartWith("Type a word");
  expect(searchStatus(true, "hub", 3)).toContain("Enter open");
  expect(searchStatus(true, " zz ", 0)).toStartWith("Nothing matches “zz”");
});

test("the arrows move around the ends of the results", () => {
  expect(movedTo("ArrowDown", 0, 3)).toBe(1);
  expect(movedTo("ArrowDown", 2, 3)).toBe(0);
  expect(movedTo("ArrowUp", 0, 3)).toBe(2);
  expect(movedTo("ArrowUp", 0, 0)).toBe(0);
  expect(movedTo("a", 0, 3)).toBeUndefined();
});

test("search opens on / outside a field, and on Command or Control K anywhere", () => {
  const key = (k: string, held = {}) => ({
    key: k,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    ...held,
  });
  expect(opensSearch(key("/"), false)).toBe(true);
  expect(opensSearch(key("/"), true)).toBe(false);
  expect(opensSearch(key("/", { ctrlKey: true }), false)).toBe(false);
  expect(opensSearch(key("k"), false)).toBe(false);
  expect(opensSearch(key("k", { metaKey: true }), true)).toBe(true);
  expect(opensSearch(key("k", { ctrlKey: true }), false)).toBe(true);
});

test("takes a search index only when every entry can be searched", () => {
  const entry = {
    kind: "Page",
    label: "Docs",
    sub: "",
    href: "/docs/",
    key: "",
  };
  expect(isSearchIndex([entry])).toBe(true);
  expect(isSearchIndex([])).toBe(true);
  expect(isSearchIndex([entry, {}])).toBe(false);
  expect(isSearchIndex([null])).toBe(false);
  expect(isSearchIndex({ entries: [entry] })).toBe(false);
});
