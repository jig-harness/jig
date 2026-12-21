// Scope: the name a menu shows above its choices, which is no choice itself.
import { expect, test } from "bun:test";
import { choice, h, nameMenu, setChoices } from "../dom.ts";
import { useDocument } from "./dom.ts";

useDocument();

test("a menu keeps its name above new choices, and the name is no choice", () => {
  const menu = h("select", "", choice("a", "First"), choice("b", "Second"));
  nameMenu(menu, "Repository");
  expect(menu.getAttribute("aria-label")).toBe("Repository");
  const heading = menu.firstElementChild;
  expect(heading?.textContent).toBe("Repository");
  expect(heading?.getAttribute("aria-hidden")).toBe("true");
  expect([...menu.options].map(({ value }) => value)).toEqual(["a", "b"]);
  menu.value = "b";
  expect(menu.selectedIndex).toBe(1);
  setChoices(menu, [choice("c"), choice("d")]);
  expect(menu.firstElementChild).toBe(heading);
  expect(menu.querySelectorAll(".pick-heading")).toHaveLength(1);
  expect([...menu.options].map(({ value }) => value)).toEqual(["c", "d"]);
  menu.value = "d";
  expect(menu.value).toBe("d");
});
