import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Window } from "happy-dom";

const root = join(import.meta.dir, "builder");
const read = (file: string) => readFileSync(join(root, file), "utf8");

test("the builder and catalog include their offline dependencies in order", () => {
  const scriptNames = (page: string) =>
    [...read(page).matchAll(/<script src="([^"]+)"/g)].map((hit) => hit[1]);
  const catalog = ["theme.js", "generated/catalog.js"];
  expect(scriptNames("index.html")).toEqual([
    ...catalog,
    "engine.js",
    "builder.js",
  ]);
  expect(scriptNames("coverage.html")).toEqual(catalog);
  for (const asset of [
    require.resolve("./builder/theme.js"),
    require.resolve("./builder/builder.css"),
    require.resolve("./builder/engine.js"),
    require.resolve("./builder/builder.js"),
    require.resolve("./builder/generated/catalog.js"),
  ]) {
    expect(read("index.html")).toContain(basename(asset));
  }
  expect(read("coverage.html")).toContain("builder.css");
  expect(read("generated/catalog.js")).toContain(
    basename(require.resolve("./builder/build-catalog.mjs")),
  );
});

test("builder field starters round-trip with both comment modes and honor file restrictions", () => {
  require("./builder/verify-engine.cjs");
});

test("site journeys lead to catalog fields and leave a path back to the guide", () => {
  const page = read("index.html");
  expect(page).toContain('href="../index.html"');
  expect(page).toContain('href="../config.html"');
  expect(read("coverage.html")).toContain('href="index.html"');
  const home = read("../index.html");
  expect(home).toContain('href="builder/index.html"');
  expect(home).toContain('href="builder/coverage.html"');
  const guide = read("../config.html");
  for (const scope of ["repo", "local"]) {
    expect(guide).toContain(
      `href="builder/index.html#${scope}/drive.max_rounds"`,
    );
  }
  expect(read("../shared.js")).toContain("builder/generated/catalog.js");
  const catalog: { fields: { key: string; scopes: string[] }[] } = JSON.parse(
    read("generated/catalog.js")
      .replace(/^[\s\S]*?window\.CATALOG = /, "")
      .trim()
      .slice(0, -1),
  );
  const destinations = new Set(
    catalog.fields.flatMap(({ key, scopes }) =>
      scopes.map((scope) => scope + "/" + encodeURIComponent(key)),
    ),
  );
  for (const markup of [
    home,
    guide,
    read("../docs.html"),
    read("../explore.html"),
  ]) {
    for (const [, target] of markup.matchAll(
      /href="builder\/index.html#([^"]+)"/g,
    )) {
      expect(destinations.has(target ?? "")).toBe(true);
    }
  }
});

test("an incomplete setting link stops after its error instead of opening the field", () => {
  const page = read("index.html");
  const parser = page.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (!parser) throw new Error("Expected the inline browser parser");
  const html = page.replace(/<script(?: [^>]*)?>[\s\S]*?<\/script>/g, "");
  const window = new Window({
    url: "https://relay.example/builder/index.html#repo/drive.max_rounds/%XX",
  });
  Object.assign(window, { structuredClone });
  window.document.write(html);
  window.document.close();
  window.eval(parser);
  for (const script of [
    "theme.js",
    "generated/catalog.js",
    "engine.js",
    "builder.js",
  ]) {
    window.eval(read(script));
  }
  expect(window.document.querySelector("#toast")?.textContent).toBe(
    "This setting link is incomplete.",
  );
  expect(
    window.document
      .querySelector("#nav .navitem.active")
      ?.getAttribute("data-nav"),
  ).toBe("goal-limits");
});
