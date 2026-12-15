import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

// A reviewer can carry these pages away from the checkout. Their browser
// loads scripts and styles by filename, including the search indexes.
const direct = [
  require.resolve("./atlas.css"),
  require.resolve("./atlas.js"),
  require.resolve("./cases.css"),
  require.resolve("./docs.css"),
  require.resolve("./docs.js"),
  require.resolve("./explore.css"),
  require.resolve("./explore.js"),
  require.resolve("./home.css"),
  require.resolve("./home.js"),
  require.resolve("./language.css"),
  require.resolve("./language.js"),
  require.resolve("./scenes.css"),
  require.resolve("./shared.css"),
  require.resolve("./shared.js"),
  require.resolve("./system.css"),
  require.resolve("./system.js"),
  require.resolve("./visuals.css"),
  require.resolve("./visuals.js"),
];
const search = [
  require.resolve("./atlas-search.js"),
  require.resolve("./docs-search.js"),
  require.resolve("./system-search.js"),
];
const files = readdirSync(import.meta.dir);
const pageAssets: Record<string, string[]> = {
  "atlas.html": ["shared.css", "atlas.css", "shared.js", "atlas.js"],
  "cases.html": [
    "shared.css",
    "explore.css",
    "cases.css",
    "scenes.css",
    "shared.js",
    "explore.js",
  ],
  "config.html": ["shared.css", "docs.css", "shared.js", "docs.js"],
  "docs.html": ["shared.css", "docs.css", "shared.js", "docs.js"],
  "explore.html": ["shared.css", "explore.css", "shared.js", "explore.js"],
  "index.html": ["shared.css", "home.css", "shared.js", "home.js"],
  "language.html": ["shared.css", "language.css", "shared.js", "language.js"],
  "sitemap.html": ["shared.css", "docs.css", "shared.js", "docs.js"],
  "system.html": ["shared.css", "system.css", "shared.js", "system.js"],
  "visuals.html": ["shared.css", "visuals.css", "shared.js", "visuals.js"],
};

test("each handoff page loads its required styles and scripts", () => {
  expect(Object.keys(pageAssets).sort()).toEqual(
    files.filter((name) => name.endsWith(".html")).sort(),
  );
  for (const [page, expected] of Object.entries(pageAssets)) {
    const html = readFileSync(join(import.meta.dir, page), "utf8");
    const head = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? "";
    const sources = [
      ...head.matchAll(/(?:href|src)="([^"]+\.(?:css|js))"/g),
    ].map((match) => match[1]);
    expect(sources.sort()).toEqual(expected.sort());
  }
});

test("the handoff includes its direct and dynamically loaded assets", () => {
  expect(files.filter((file) => /\.(css|js)$/.test(file)).sort()).toEqual(
    [...direct, ...search].map((p) => basename(p)).sort(),
  );
});
