import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type NavEntry, placeOf, releaseIn } from "./site.ts";

describe("placeOf", () => {
  const at = (path: string) => {
    const place = placeOf(path);
    return [place?.entry.label, place?.page?.label];
  };

  test("places a page below a menu page at that page", () => {
    expect(at("/modules/M2/")).toEqual(["Docs", "Modules"]);
    expect(at("/skills/drive-pr/skill/")).toEqual(["Docs", "Skills"]);
  });

  test("prefers the page over the overview whose address begins it", () => {
    expect(at("/factory/line/")).toEqual(["How it works", "The line"]);
    expect(at("/factory/")).toEqual(["How it works", "Overview"]);
  });

  test("reads an address without its last slash, and the home page as none", () => {
    expect(at("/adopt/plugin")).toEqual(["Adopt", "Plugin guide"]);
    expect(placeOf("/")).toBeUndefined();
  });

  test("places a page that left the menu nowhere", () => {
    expect(placeOf("/features/")).toBeUndefined();
  });

  test("places a page of an entry that has no pages at the entry", () => {
    const nav: NavEntry[] = [{ label: "One", href: "/one/" }];
    expect(placeOf("/one/deeper/", nav)).toEqual({
      entry: { label: "One", href: "/one/" },
    });
  });
});

describe("the hub's status", () => {
  test("its version is read, never written", () => {
    const status = readFileSync(
      join(import.meta.dir, "../components/HubStatus.astro"),
      "utf8",
    );
    expect(status).not.toMatch(/v?\d+\.\d+\.\d+/);
  });
});

describe("the version the pages describe", () => {
  const changelog = [
    "## [Unreleased]",
    "## [1.10.0] - 2026-02-03",
    "### Added",
    "## [1.9.0] - 2026-01-02",
  ].join("\n\n");

  test("is the newest release when a build is asked for none", () => {
    expect(releaseIn(changelog)).toEqual({
      version: "1.10.0",
      date: "2026-02-03",
    });
    // The repository's own changelog has one, whatever its manifests say.
    const own = releaseIn(
      readFileSync(join(import.meta.dir, "../../../CHANGELOG.md"), "utf8"),
    );
    expect(own.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(own.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("is the release asked for, without a date when it has no heading", () => {
    expect(releaseIn(changelog, "1.9.0").date).toBe("2026-01-02");
    expect(releaseIn(changelog, "1.8.0")).toEqual({
      version: "1.8.0",
      date: "",
    });
  });
});
