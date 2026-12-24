import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MOVED_ANCHORS,
  MOVED_PAGES,
  REFERENCE,
  stationHref,
} from "./factory-anchors.ts";
import { NAV } from "./site.ts";
import { sections } from "./source.ts";
import { STATION_WORDS } from "./stations.ts";
import { headingId } from "./view.ts";

const pagesDir = join(import.meta.dir, "../pages/factory");
const document = readFileSync(
  join(import.meta.dir, "../../../FACTORY.md"),
  "utf8",
);
const headings = new Set(
  [...document.matchAll(/^#{2,3} (.+)$/gm)].map((m) => headingId(m[1] ?? "")),
);

/** Whether an address the forwards use names something that is there. */
function lands(href: string): boolean {
  const [page = "", id] = href.split("#");
  if (page === REFERENCE) return !id || headings.has(id);
  if (page !== "/factory/line/") return false;
  const source = readFileSync(join(pagesDir, "line.astro"), "utf8");
  return (
    !id ||
    source.includes(`id="${id}"`) ||
    Object.keys(STATION_WORDS).some((b) => id === `station-${b}`)
  );
}

describe("the former factory addresses", () => {
  test("every anchor and page forwards to a place that is there", () => {
    expect(sections(document).length).toBeGreaterThan(5);
    const targets = [
      ...Object.values(MOVED_ANCHORS),
      ...Object.values(MOVED_PAGES).flatMap((p) => [
        p.to,
        ...Object.values(p.anchors),
      ]),
    ];
    expect(targets.length).toBeGreaterThan(40);
    expect(targets.filter((t) => !lands(t))).toEqual([]);
  });

  test("a station's address is the line's, a design stage's the reference's", () => {
    expect(stationHref("b4")).toBe("/factory/line/#station-b4");
    expect(stationHref("a2")).toBe(`${REFERENCE}#deciding-what-to-build`);
    expect(stationHref("band")).toBe(`${REFERENCE}#deciding-what-to-build`);
  });

  test("names nothing for a fragment that never was an anchor", () => {
    for (const id of ["constructor", "toString", "__proto__", ""])
      expect(Object.hasOwn(MOVED_ANCHORS, id)).toBe(false);
  });

  test("no moved page has a page file or a menu entry", () => {
    const hrefs = NAV.flatMap((n) => n.pages ?? []).map((p) => p.href);
    for (const old of Object.keys(MOVED_PAGES)) {
      expect(existsSync(join(pagesDir, `${old}.astro`))).toBe(false);
      expect(hrefs).not.toContain(`/factory/${old}/`);
    }
  });
});
