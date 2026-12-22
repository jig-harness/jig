// The hosted hub's conventions as GritQL rules (README.md here). Each rule
// runs alone against its fixtures: bad.ts must produce exactly the findings
// its first two lines state (how many, and on which lines), good.ts none, and
// every finding must block, so a widened pattern fails here before it floods a
// ratchet, a narrowed one fails before it stops catching its breach, and a
// miss cannot hide behind a false positive elsewhere. The rules in
// `framework/` depend on the provisional framework and are switched off
// together.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  expectedFindings,
  FIXTURES,
  fixtureFiles,
  ruleDiagnostics,
  ruleDiagnosticsOf,
  ruleNames,
} from "../../../lib/test-helpers/grit-fixtures.ts";

const root = join(import.meta.dir, "..", "..", "..");
const general = import.meta.dir;
const framework = join(import.meta.dir, "framework");
// The framework rules are removed with their directory, so every test that
// names them reads the directory only while it exists.
const dirs = existsSync(framework) ? [general, framework] : [general];

/** The lines a bad fixture's second line (`// at: 4, 7`) says the findings start on. */
function expectedLines(fixturePath: string): number[] {
  const stated = /^\/\/ at: ([\d, ]+)$/m.exec(
    readFileSync(fixturePath, "utf8").split("\n")[1] ?? "",
  )?.[1];
  if (stated === undefined)
    throw new Error(
      `${fixturePath}: the second line must read "// at: <lines>"`,
    );
  return stated.split(",").map((n) => Number(n.trim()));
}

test("the general rules are the conventions the design states", () => {
  expect(ruleNames(general)).toEqual([
    "hub-cli-flag",
    "hub-error-code",
    "hub-field-case",
    "hub-message-kind",
  ]);
});

test.skipIf(!existsSync(framework))(
  "the framework rules are the ones that name the provisional framework",
  () => {
    expect(ruleNames(framework)).toEqual([
      "hub-route-import-type",
      "hub-viewer-no-server",
    ]);
  },
);

for (const dir of dirs) {
  test(`every rule under ${dir.slice(root.length + 1)} has fixtures`, () => {
    for (const rule of ruleNames(dir))
      expect(fixtureFiles(dir, rule)).toEqual([...FIXTURES]);
  });
  for (const rule of ruleNames(dir))
    for (const fixture of FIXTURES)
      test(`${rule}: ${fixture}`, () => {
        const path = join(dir, "fixtures", rule, fixture);
        const found = ruleDiagnostics(dir, rule, fixture);
        expect(found.length).toBe(expectedFindings(path));
        // Each finding stands where the fixture says, so a missed breach is
        // not offset by a false positive on its neighbour.
        expect(found.map((d) => d.line).sort((a, b) => a - b)).toEqual(
          fixture === "bad.ts" ? expectedLines(path) : [],
        );
        for (const d of found) {
          // A ratchet counts plugin findings by this tag, and a finding blocks.
          expect(d.message.startsWith(`jig/${rule}: `)).toBe(true);
          expect(d.severity).toBe("error");
        }
      });
}

// The viewer rule resolves a relative specifier against the importing file's
// depth below `packages/app/src/`: it takes `depth + 2` climbs (`depth + 3`
// when the path spells `packages/`) to reach a sibling package.
test.skipIf(!existsSync(framework))(
  "hub-viewer-no-server reads a relative import by the importer's depth",
  () => {
    for (let depth = 0; depth <= 6; depth++) {
      const lintPath = `packages/app/src/${"d/".repeat(depth)}f.ts`;
      const up = (n: number) => "../".repeat(n);
      const found = (specifier: string) =>
        ruleDiagnosticsOf(
          framework,
          "hub-viewer-no-server",
          `import { x } from "${specifier}";\nexport { x };\n`,
          lintPath,
        ).length;
      // Deeper than five folders below `src/` is not read.
      const read = depth <= 5 ? 1 : 0;
      expect(found(`${up(depth + 2)}hub/src/x`)).toBe(read);
      expect(found(`${up(depth + 3)}packages/harness/src/x`)).toBe(read);
      // One climb fewer stays inside the viewer's package; one more leaves the repository.
      expect(found(`${up(depth + 1)}hub/src/x`)).toBe(0);
      expect(found(`${up(depth + 3)}hub/src/x`)).toBe(0);
    }
  },
);

// The viewer rule reads an importer at most five folders below `src/`. The
// source folder must stay within that, so a deeper file fails here instead of
// escaping the rule.
test.skipIf(!existsSync(framework))(
  "the viewer's source stays within the depth hub-viewer-no-server reads",
  () => {
    const src = join(root, "packages", "app", "src");
    const deepest = (dir: string, depth: number): number =>
      readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name !== "node_modules")
        .reduce(
          (max, e) => Math.max(max, deepest(join(dir, e.name), depth + 1)),
          depth,
        );
    expect(existsSync(src) ? deepest(src, 0) : 0).toBeLessThanOrEqual(5);
  },
);

/** A design file's text with line breaks folded and Markdown links reduced to their text. */
function designText(file: string): string {
  return readFileSync(join(root, "design", file), "utf8")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ");
}

// A rule's message quotes the design sentence it enforces and names the
// design file, so the author sees the convention beside the failure. The
// quote is found in the file the message names.
test("each rule's message quotes its design sentence and names the file", () => {
  for (const dir of dirs)
    for (const rule of ruleNames(dir)) {
      const text = readFileSync(join(dir, `${rule}.grit`), "utf8");
      const messages = [...text.matchAll(/message = "(jig\/[^"]*)"/g)].map(
        (m) => m[1] ?? "",
      );
      expect(messages.length).toBeGreaterThan(0);
      for (const message of messages) {
        const file = /design\/(hub-(?:interfaces|application)\.md)/.exec(
          message,
        )?.[1];
        expect(file).toBeDefined();
        const quotes = [...message.matchAll(/“([^”]+)”/g)].map(
          (m) => m[1] ?? "",
        );
        expect(quotes.length).toBeGreaterThan(0);
        const design = designText(file ?? "");
        for (const quote of quotes)
          expect(design).toContain(quote.replace(/\s+/g, " "));
      }
    }
});

type Registration = { path: string; includes?: string[] };
const registrations = (): Registration[] =>
  (
    JSON.parse(readFileSync(join(root, "biome.json"), "utf8")) as {
      plugins: Registration[];
    }
  ).plugins.filter((p) => p.path.includes("/hub-grit/"));

const EXCLUDED = [
  "!**/__tests__/**",
  "!**/*.{test,spec}.{ts,tsx}",
  "!**/*_{test,spec}.{ts,tsx}",
];
const SRC = (pkg: string, ext: string) => `packages/${pkg}/src/**/*.${ext}`;
/** Where each rule runs: production sources outside tests, as the design's conventions apply to them. */
const SCOPES: Record<string, string[]> = {
  "hub-field-case": [SRC("*", "ts"), SRC("*", "tsx"), ...EXCLUDED],
  "hub-message-kind": [SRC("*", "ts"), SRC("*", "tsx"), ...EXCLUDED],
  "hub-error-code": [SRC("*", "ts"), SRC("*", "tsx"), ...EXCLUDED],
  "hub-cli-flag": [SRC("*", "ts"), SRC("*", "tsx"), ...EXCLUDED],
  "hub-route-import-type": [
    SRC("app", "ts"),
    SRC("app", "tsx"),
    SRC("harness", "ts"),
    SRC("harness", "tsx"),
    ...EXCLUDED,
  ],
  "hub-viewer-no-server": [SRC("app", "ts"), SRC("app", "tsx"), ...EXCLUDED],
};

// Each rule file is registered once, in the scope above: a rule dropped,
// registered twice, or widened to a directory the design leaves alone (or
// narrowed to one file type) fails here.
test("biome.json registers each rule once, in the scope the design gives it", () => {
  const found = registrations();
  const expected = dirs.flatMap((dir) =>
    ruleNames(dir).map((rule) => ({
      path: `./${posix.join("tools", "quality", "hub-grit", dir === framework ? "framework" : "", `${rule}.grit`)}`,
      includes: SCOPES[rule] ?? [],
    })),
  );
  expect(found.sort((a, b) => a.path.localeCompare(b.path))).toEqual(
    expected.sort((a, b) => a.path.localeCompare(b.path)),
  );
});

// The framework rules can be removed in one change: biome.json lists exactly
// the rule files in framework/, in one run, after every other plugin.
test.skipIf(!existsSync(framework))(
  "biome.json lists the framework rules together and last",
  () => {
    const biome = JSON.parse(
      readFileSync(join(root, "biome.json"), "utf8"),
    ) as { plugins: { path: string }[] };
    const paths = biome.plugins.map((p) => p.path);
    const inFramework = paths.filter((p) => p.includes("/hub-grit/framework/"));
    expect(inFramework.map((p) => p.split("/").at(-1)).sort()).toEqual(
      readdirSync(framework)
        .filter((f) => f.endsWith(".grit"))
        .sort(),
    );
    expect(paths.slice(-inFramework.length)).toEqual(inFramework);
  },
);
