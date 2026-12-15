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

test("the browser can resolve every script and stylesheet in the handoff", () => {
  const sources = new Set<string>();
  for (const file of files.filter((name) => name.endsWith(".html"))) {
    const html = readFileSync(join(import.meta.dir, file), "utf8");
    for (const match of html.matchAll(/(?:href|src)="([^"]+\.(?:css|js))"/g)) {
      if (match[1]) sources.add(match[1]);
    }
  }
  expect([...sources].sort()).toEqual(direct.map((p) => basename(p)).sort());
  expect(files.filter((file) => /\.(css|js)$/.test(file)).sort()).toEqual(
    [...direct, ...search].map((p) => basename(p)).sort(),
  );
});
