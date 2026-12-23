import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NAV, type NavEntry, placeOf } from "./site.ts";

const pagesDir = join(import.meta.dir, "../pages");

describe("placeOf", () => {
  const at = (path: string) => {
    const place = placeOf(path);
    return [place?.entry.label, place?.page?.label];
  };

  test("places a page below a menu page at that page", () => {
    expect(at("/modules/M2/")).toEqual(["Docs", "Modules"]);
    expect(at("/skills/drive-pr/skill/")).toEqual(["Docs", "Skills"]);
    expect(at("/features/")).toEqual(["How it works", "What you get"]);
  });

  test("prefers the page over the overview whose address begins it", () => {
    expect(at("/factory/line/")).toEqual(["How it works", "The line"]);
    expect(at("/factory/")).toEqual(["How it works", "Overview"]);
  });

  test("reads an address without its last slash, and the home page as none", () => {
    expect(at("/adopt/plugin")).toEqual(["Adopt", "The plugin"]);
    expect(placeOf("/")).toBeUndefined();
  });

  test("places a page of an entry that has no pages at the entry", () => {
    const nav: NavEntry[] = [{ label: "One", href: "/one/" }];
    expect(placeOf("/one/deeper/", nav)).toEqual({
      entry: { label: "One", href: "/one/" },
    });
  });
});

describe("the menu", () => {
  test("leads only to pages the site has", () => {
    const missing = NAV.flatMap((n) => [n, ...(n.pages ?? [])])
      .map((l) => l.href.slice(1, -1))
      .filter(
        (p) =>
          !existsSync(join(pagesDir, `${p}.astro`)) &&
          !existsSync(join(pagesDir, p, "index.astro")),
      );
    expect(missing).toEqual([]);
  });

  test("the version in the hub's status is read, never written", () => {
    const status = readFileSync(
      join(import.meta.dir, "../components/HubStatus.astro"),
      "utf8",
    );
    expect(status).not.toMatch(/v?\d+\.\d+\.\d+/);
  });
});
