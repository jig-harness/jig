import { expect, test } from "bun:test";
import { shortcut } from "./shortcuts";

test("go to requires the prefix and drops unknown destinations", () => {
  expect(shortcut({ key: "g" })).toBe("goto");
  for (const [key, page] of Object.entries({
    w: "#work",
    m: "#merge",
    i: "#inbox",
    q: "#queue",
    h: "#health",
    a: "#account",
  })) {
    expect(shortcut({ key })).toBeNull();
    expect(shortcut({ key }, true)).toBe(page);
  }
  expect(shortcut({ key: "j" }, true)).toBeNull();
  expect(shortcut({ key: "Escape" }, true)).toBe("escape");
});

test("commands distinguish the palette from previous row", () => {
  expect(shortcut({ key: "k", ctrlKey: true })).toBe("palette");
  expect(shortcut({ key: "k", metaKey: true })).toBe("palette");
  expect(shortcut({ key: "?", shiftKey: true })).toBe("help");
  expect(shortcut({ key: "/" })).toBe("search");
  expect(shortcut({ key: "j" })).toBe("next");
  expect(shortcut({ key: "k" })).toBe("previous");
  expect(shortcut({ key: "Enter" })).toBe("open");
});

test("typing, browser shortcuts and focused controls retain their keys", () => {
  for (const modifier of [
    { altKey: true },
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { isComposing: true },
    { defaultPrevented: true },
  ]) {
    expect(shortcut({ key: "j", ...modifier })).toBeNull();
  }
  const target = (tag: string) =>
    Object.assign(new EventTarget(), {
      closest: (selector: string) => selector.includes(tag),
    });
  for (const tag of ["input", "select", "textarea", "dialog"]) {
    expect(shortcut({ key: "g", target: target(tag) })).toBeNull();
  }
  for (const tag of ["button", "a[href]", "summary"]) {
    expect(shortcut({ key: "Enter", target: target(tag) })).toBeNull();
  }
});

test("page searches allow Escape and palette while retaining typing", () => {
  const target = Object.assign(new EventTarget(), {
    closest: (selector: string) => selector.includes("input"),
    matches: (selector: string) => selector.includes("Search"),
  });
  expect(shortcut({ key: "Escape", target })).toBe("escape");
  expect(shortcut({ key: "k", ctrlKey: true, target })).toBe("palette");
  expect(shortcut({ key: "k", target })).toBeNull();
});

test("the palette shortcut works from selects and palette controls", () => {
  const target = (tag: string) =>
    Object.assign(new EventTarget(), {
      closest: (selector: string) => selector.includes(tag),
    });
  expect(shortcut({ key: "k", ctrlKey: true, target: target("select") })).toBe(
    "palette",
  );
  expect(shortcut({ key: "k", metaKey: true, target: target("input") })).toBe(
    "palette",
  );
});
