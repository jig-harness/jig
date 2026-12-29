// Scope: what the keys do on a page: which row they reach, what opens, and
// that they leave a list alone where it has no room for details.
import { expect, test } from "bun:test";
import { h, link } from "../dom.ts";
import { Keyboard, LetterKeys, nextRow } from "../keyboard.ts";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { SearchPalette } from "../palette.ts";
import { createWorkingSet } from "../repo-picker.ts";
import { until, useDocument } from "./dom.ts";
import { ready, snapshot } from "./fixtures.ts";

useDocument();

type Layout = "split" | "list" | "detail";

function storage(kept = new Map<string, string>()) {
  return {
    kept,
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  };
}

function page(
  layout: Layout = "split",
  opened: string | undefined = "#work/a",
) {
  const said: string[] = [];
  const back = link("← All work", "#work", "detail-back");
  back.addEventListener("click", () => said.push("back"));
  const list = h("ul", "");
  const find = h("input");
  const grid = h(
    "div",
    "",
    h("label", "query-find", find),
    list,
    h("aside", "work-detail", back),
  );
  const paint = (current: string | undefined) =>
    list.replaceChildren(
      ...["#work/a", "#work/b", "#work/c"].map((href) => {
        const title = link(href, href, "record-title");
        title.dataset.focus = href;
        if (href === current) title.setAttribute("aria-current", "true");
        return h("li", "work-row", title);
      }),
    );
  paint(opened);
  document.body.append(grid);
  const letters = new LetterKeys(storage());
  const end = new AbortController();
  const keyboard = new Keyboard(
    {
      grid,
      pages: () => ["work", "merge", "account"],
      layout: () => layout,
      preview: (href) => {
        said.push(`preview ${href}`);
        paint(href);
      },
      open: (href) => said.push(`open ${href}`),
      find: () => said.push("find"),
      pickEpic: () => said.push("epic") > 0,
    },
    letters,
    end.signal,
  );
  document.body.append(keyboard.root);
  const press = (key: string, over: Record<string, unknown> = {}) => {
    const event = new window.KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      ...over,
    });
    (document.activeElement ?? document.body).dispatchEvent(event);
    return event.defaultPrevented;
  };
  const at = () => document.activeElement?.textContent;
  return { said, press, at, find, keyboard, letters, end };
}

test("beside its details a list goes on from the open row", () => {
  expect(nextRow(1, 3, -1, 0, true)).toBe(1);
  expect(nextRow(-1, 3, -1, 2, true)).toBe(1);
  expect(nextRow(1, 3, 1, 0, true)).toBe(2);
  expect(nextRow(1, 3, 2, 2, true)).toBe(2);
  // Alone, it starts at an edge.
  expect(nextRow(1, 3, -1, 1, false)).toBe(0);
  expect(nextRow(-1, 3, -1, 1, false)).toBe(2);
  expect(nextRow(-1, 3, 0, 1, false)).toBe(0);
});

test("j and k move the focus, and the details follow", () => {
  const { said, press, at, end } = page();
  expect(press("j")).toBe(true);
  expect(at()).toBe("#work/b");
  press("j");
  press("j");
  expect(at()).toBe("#work/c");
  press("k");
  expect(at()).toBe("#work/b");
  // The last row has nothing after it, so it is not asked for again.
  expect(said).toEqual([
    "preview #work/b",
    "preview #work/c",
    "preview #work/b",
  ]);
  end.abort();
  expect(press("j")).toBe(false);
});

test("a list without room for details opens nothing by itself", () => {
  const { said, press, at } = page("list", undefined);
  press("j");
  press("j");
  expect(at()).toBe("#work/b");
  expect(said).toEqual([]);
});

test("an item on its own page keeps the rows behind it, and Escape leads back", () => {
  const { said, press, end } = page("detail");
  expect(press("j")).toBe(false);
  // Its list and the search in it are out of sight.
  press("/");
  expect(said).toEqual(["find"]);
  expect(press("Escape")).toBe(true);
  expect(said).toEqual(["find", "back"]);
  end.abort();
  expect(page("split").press("Escape")).toBe(false);
});

test("e opens the menu of epics where the list is", () => {
  const { said, press, end } = page();
  expect(press("e")).toBe(true);
  end.abort();
  expect(page("detail").press("e")).toBe(false);
  expect(said).toEqual(["epic"]);
});

test("g names the pages that are there and waits for one letter", () => {
  const { said, press, keyboard } = page();
  press("g");
  expect(keyboard.root.hidden).toBe(false);
  expect(
    [...keyboard.root.querySelectorAll("span")].map((node) => node.textContent),
  ).toEqual(["wWork", "mMerge", "aAccount"]);
  press("m");
  expect(keyboard.root.hidden).toBe(true);
  expect(said).toEqual(["open #merge"]);
  press("m");
  press("g");
  // Health is not served here.
  expect(press("h")).toBe(false);
  press("g");
  press("Escape");
  expect(said).toEqual(["open #merge"]);
  expect(keyboard.root.hidden).toBe(true);
});

test("Escape ends the wait of g and leaves an open item alone", () => {
  const { said, press } = page("detail");
  press("g");
  expect(press("Escape")).toBe(false);
  expect(said).toEqual([]);
});

test("/ goes to the list's search, and Escape leaves it", () => {
  const { press, find, at } = page();
  press("j");
  press("/");
  expect(document.activeElement).toBe(find);
  expect(press("j")).toBe(false);
  press("Escape");
  expect(at()).toBe("#work/b");
});

test("letters can be switched off, and stay off", () => {
  const { said, press, letters } = page();
  letters.on = false;
  for (const key of ["j", "g", "/", "?"]) expect(press(key)).toBe(false);
  press("k", { ctrlKey: true });
  expect(said).toEqual(["find"]);
  const { kept, ...rest } = storage();
  new LetterKeys({ ...rest }).on = false;
  expect(new LetterKeys(storage(kept)).on).toBe(false);
  // A browser that keeps nothing still does as it is told for now.
  const blocked = new LetterKeys({
    getItem: () => {
      throw new Error("Blocked");
    },
    setItem: () => {
      throw new Error("Blocked");
    },
  });
  expect(blocked.on).toBe(true);
  blocked.on = false;
  expect(blocked.on).toBe(false);
});

test("the search offers the pages, with their keys while letters work", () => {
  const letters = new LetterKeys(storage());
  const viewer = {
    state: { phase: "live" },
    list: () => new Promise(() => undefined),
  } as unknown as LiveViewer;
  const palette = new SearchPalette(
    viewer,
    h("button"),
    () => ["work", "merge", "account"],
    letters,
    createWorkingSet(
      { change: () => new Promise(() => undefined) },
      () => undefined,
    ),
  );
  document.body.append(palette.root);
  palette.open();
  const offered = () =>
    [...palette.root.querySelectorAll("a")].map((node) => [
      node.textContent,
      node.getAttribute("href"),
    ]);
  expect(offered()).toEqual([
    ["Workg w", "#work"],
    ["Mergeg m", "#merge"],
    ["Accountg a", "#account"],
  ]);
  const [input] = palette.root.querySelectorAll("input");
  if (!input) throw new Error("No input");
  input.value = "me";
  input.dispatchEvent(new Event("input"));
  expect(offered()).toEqual([["Mergeg m", "#merge"]]);
  const toggle = palette.root.querySelector<HTMLInputElement>(
    "input[type=checkbox]",
  );
  if (!toggle) throw new Error("No switch");
  toggle.checked = false;
  toggle.dispatchEvent(new Event("change"));
  expect(letters.on).toBe(false);
  expect(offered()).toEqual([["Merge", "#merge"]]);
  palette.clear();
});

test("search restores a row replaced while the dialog is open", async () => {
  const opener = link("Item", "#work/a");
  opener.dataset.focus = "row-a";
  document.body.append(opener);
  opener.focus();
  const palette = new SearchPalette(
    { state: { phase: "live" } } as LiveViewer,
    h("button"),
    () => ["work"],
    new LetterKeys(storage()),
    createWorkingSet(
      { change: () => new Promise(() => undefined) },
      () => undefined,
    ),
  );
  document.body.append(palette.root);
  palette.open();
  const updated = opener.cloneNode(true) as HTMLElement;
  opener.replaceWith(updated);
  palette.root.close();
  await until(() => document.activeElement === updated);
});

test("an open search refreshes outside results while keeping the selected link", async () => {
  let state = {
    phase: "live",
    current: true,
    now: 0,
    scopeEpoch: 1,
    view: { activeWork: true },
  } as LiveState;
  let title = "Fabricated first result";
  const viewer = {
    get state() {
      return state;
    },
    list: () =>
      Promise.resolve({ items: [{ ...ready, title }], page: snapshot.page }),
  } as unknown as LiveViewer;
  const workingSet = createWorkingSet(
    { change: () => new Promise(() => undefined) },
    () => undefined,
  );
  workingSet.sync(state);
  const palette = new SearchPalette(
    viewer,
    h("button"),
    () => [],
    new LetterKeys(storage()),
    workingSet,
  );
  document.body.append(palette.root);
  try {
    palette.open();
    const input = palette.root.querySelector("input");
    if (!input) throw new Error("Missing search input");
    input.value = "fabricated";
    input.dispatchEvent(new Event("input"));
    await until(() => palette.root.textContent?.includes(title) === true);
    const result = palette.root.querySelector("a");
    if (!result) throw new Error("Missing search result");
    result.focus();
    title = "Fabricated revised result";
    state = { ...state, now: 20_000 };
    palette.update(state, false);
    await until(
      () => document.activeElement?.textContent?.includes(title) === true,
    );
  } finally {
    palette.clear();
  }
});

test("search stays open while Enter confirms IME text", () => {
  const palette = new SearchPalette(
    { state: { phase: "live" } } as LiveViewer,
    h("button"),
    () => ["work"],
    new LetterKeys(storage()),
    createWorkingSet(
      { change: () => new Promise(() => undefined) },
      () => undefined,
    ),
  );
  document.body.append(palette.root);
  palette.open();
  palette.root.querySelector("input")?.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
    }),
  );
  expect(palette.root.open).toBe(true);
  palette.clear();
});
