// Scope: which key means what, and where a key belongs to something else.
import { expect, test } from "bun:test";
import { destinations, shortcut } from "../shortcuts.ts";

const within = (...tags: string[]) =>
  Object.assign(new EventTarget(), {
    closest: (selector: string) => tags.some((tag) => selector.includes(tag)),
    matches: (selector: string) =>
      tags.includes("find") && selector === ".query-find input",
  });

test("a letter opens a page only after g", () => {
  expect(shortcut({ key: "g" })).toBe("goto");
  for (const [key, page] of Object.entries(destinations)) {
    expect(shortcut({ key })).toBeUndefined();
    expect(shortcut({ key }, true)).toEqual({ page });
  }
  expect(shortcut({ key: "j" }, true)).toBeUndefined();
  expect(shortcut({ key: "constructor" }, true)).toBeUndefined();
  expect(shortcut({ key: "Escape" }, true)).toBe("escape");
});

test("k moves up, and opens the search with Ctrl or the Mac's key", () => {
  expect(shortcut({ key: "k", ctrlKey: true })).toBe("palette");
  expect(shortcut({ key: "K", metaKey: true })).toBe("palette");
  expect(shortcut({ key: "k", metaKey: true, ctrlKey: true })).toBeUndefined();
  expect(shortcut({ key: "?", shiftKey: true })).toBe("help");
  expect(shortcut({ key: "/", shiftKey: true })).toBe("search");
  expect(shortcut({ key: "j" })).toBe("next");
  expect(shortcut({ key: "k" })).toBe("previous");
});

test("typing, the browser's own keys and open windows keep theirs", () => {
  for (const held of [
    { altKey: true },
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { isComposing: true },
    { defaultPrevented: true },
  ])
    expect(shortcut({ key: "j", ...held })).toBeUndefined();
  for (const tag of ["input", "select", "textarea", "dialog"])
    expect(shortcut({ key: "g", target: within(tag) })).toBeUndefined();
  for (const tag of ["input", "select", "textarea"])
    expect(shortcut({ key: "k", ctrlKey: true, target: within(tag) })).toBe(
      "palette",
    );
});

test("Escape leaves the list's search, and no other field", () => {
  const key = "Escape";
  expect(shortcut({ key, target: within("input", "find") })).toBe("escape");
  expect(shortcut({ key, target: within("input") })).toBeUndefined();
  expect(shortcut({ key, target: within("select") })).toBeUndefined();
});
