import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TitleIndex, UnparsableSource } from "./titles.ts";

const temporary: string[] = [];
afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "jig-nightly-titles-"));
  temporary.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

describe("finding a recorded test in the source", () => {
  test("a commented-out import supplies no titles", () => {
    const root = repo({
      "lib/shared.ts":
        'export const t = () => test("a shared title here", () => {});\n',
      "lib/a.test.ts":
        '// import { t } from "./shared.ts";\n/* import "./shared.ts" */\n',
      "lib/b.test.ts": 'import { t } from "./shared.ts";\n',
    });
    const titles = new TitleIndex(root);
    expect(titles.has("lib/a.test.ts", "a shared title here")).toBe(false);
    expect(titles.has("lib/b.test.ts", "a shared title here")).toBe(true);
  });

  test("a string an imported file holds outside a declaration is no title", () => {
    const root = repo({
      "lib/fixtures.ts": [
        'export const NAME = "a removed test of note";',
        'export const rows = { data: "./data.json" };',
      ].join("\n"),
      "lib/data.json": '{ "title": "a test named only in data" }\n',
      "lib/a.test.ts": [
        'import { NAME } from "./fixtures.ts";',
        'import data from "./data.json";',
        'test("a test that still exists", () => {});',
      ].join("\n"),
    });
    const titles = new TitleIndex(root);
    expect(titles.has("lib/a.test.ts", "a test that still exists")).toBe(true);
    expect(titles.has("lib/a.test.ts", "a removed test of note")).toBe(false);
    expect(titles.has("lib/a.test.ts", "a test named only in data")).toBe(
      false,
    );
  });

  test("finds titles in the test file and what it imports, placeholders included", () => {
    const root = repo({
      "lib/shared/suite.ts":
        'export const suite = () => it("a browser is available where one is required", () => {});\n',
      "lib/a.test.ts": [
        'import { suite } from "./shared/suite.ts";',
        'describe("outer > block", () => {',
        '  test.each([[1]])("each row %p is checked", () => {});',
        '  test.each([{ n: 1 }])("names $n in its title", () => {});',
        "});",
        "suite();",
      ].join("\n"),
    });
    const titles = new TitleIndex(root);
    expect(
      titles.has(
        "lib/a.test.ts",
        "a browser is available where one is required",
      ),
    ).toBe(true);
    expect(
      titles.has(
        "lib/a.test.ts",
        'outer > block > each row {"pr":1} is checked',
      ),
    ).toBe(true);
    expect(
      titles.has("lib/a.test.ts", "outer > block > names 1 in its title"),
    ).toBe(true);
    expect(titles.has("lib/a.test.ts", "outer > block > (unnamed)")).toBe(true);
    expect(titles.has("lib/a.test.ts", "(unnamed)")).toBe(true);
    expect(titles.has("lib/a.test.ts", "outer > block > a renamed test")).toBe(
      false,
    );
    expect(
      titles.has("lib/a.test.ts", "another block > each row 1 is checked"),
    ).toBe(false);
  });

  test("a name's last title is a test's and the titles before it blocks'", () => {
    const root = repo({
      "lib/a.test.ts": [
        'describe("the outer block", () => {',
        '  test("the inner test", () => {});',
        "});",
      ].join("\n"),
    });
    const titles = new TitleIndex(root);
    expect(
      titles.has("lib/a.test.ts", "the outer block > the inner test"),
    ).toBe(true);
    expect(
      titles.has("lib/a.test.ts", "the inner test > the outer block"),
    ).toBe(false);
    expect(titles.has("lib/a.test.ts", "the outer block")).toBe(false);
    expect(titles.has("lib/a.test.ts", "the inner test > (unnamed)")).toBe(
      false,
    );
    expect(titles.has("lib/a.test.ts", "the outer block > (unnamed)")).toBe(
      true,
    );
  });

  test("a test moved to another block no longer answers to its old name", () => {
    const root = repo({
      "lib/a.test.ts": [
        'describe("the first block", () => {});',
        'describe("the second block", () => {',
        '  test("the moved test", () => {});',
        "});",
      ].join("\n"),
    });
    const titles = new TitleIndex(root);
    expect(
      titles.has("lib/a.test.ts", "the second block > the moved test"),
    ).toBe(true);
    expect(
      titles.has("lib/a.test.ts", "the first block > the moved test"),
    ).toBe(false);
    expect(titles.has("lib/a.test.ts", "the moved test")).toBe(false);
  });

  test("a shared suite's test answers under the blocks of the file that calls it", () => {
    const root = repo({
      "lib/suite.ts":
        'export const suite = () => test("a shared case of note", () => {});\n',
      "lib/a.test.ts": [
        'import { suite } from "./suite.ts";',
        'describe("the calling block", () => suite());',
      ].join("\n"),
    });
    const titles = new TitleIndex(root);
    expect(
      titles.has("lib/a.test.ts", "the calling block > a shared case of note"),
    ).toBe(true);
    expect(
      titles.has("lib/a.test.ts", "an unknown block > a shared case of note"),
    ).toBe(false);
  });

  test("a runner a suite returns declares the tests of the file that destructures it", () => {
    const root = repo({
      "lib/suite.ts":
        "export const suite = async () => ({ browserIt: hasBrowser ? it : it.skip });\n",
      "lib/a.test.ts": [
        'import { suite } from "./suite.ts";',
        "const { browserIt } = await suite();",
        'describe("the card", () => {',
        '  browserIt("opens on a tap of its own space", async () => {});',
        "});",
      ].join("\n"),
    });
    const titles = new TitleIndex(root);
    expect(
      titles.has("lib/a.test.ts", "the card > opens on a tap of its own space"),
    ).toBe(true);
  });

  test("reads a helper that only calls a runner it destructures", () => {
    const root = repo({
      "lib/suite.ts":
        "export const suite = () => ({ browserIt: hasBrowser ? it : it.skip });\n",
      "lib/cases.ts": [
        'import { suite } from "./suite.ts";',
        "const { browserIt } = suite();",
        'browserIt("a case the helper declares", () => {});',
      ].join("\n"),
      "lib/a.test.ts": 'import "./cases.ts";\n',
    });
    const titles = new TitleIndex(root);
    expect(titles.has("lib/a.test.ts", "a case the helper declares")).toBe(
      true,
    );
  });

  test("follows a runner a wrapper forwards under another key", () => {
    const root = repo({
      "lib/suite.ts":
        "export const suite = () => ({ browserIt: hasBrowser ? it : it.skip });\n",
      "lib/wrapper.ts": [
        'import { suite } from "./suite.ts";',
        "export const wrap = () => {",
        "  const { browserIt } = suite();",
        "  return { wrappedIt: browserIt };",
        "};",
      ].join("\n"),
      "lib/a.test.ts": [
        'import { wrap } from "./wrapper.ts";',
        "const { wrappedIt } = wrap();",
        'wrappedIt("a case through the wrapper", () => {});',
      ].join("\n"),
    });
    const titles = new TitleIndex(root);
    expect(titles.has("lib/a.test.ts", "a case through the wrapper")).toBe(
      true,
    );
  });

  test("a runner offered through .each keeps its placeholders across files and wrappers", () => {
    const root = repo({
      "lib/suite.ts":
        "export const suite = () => ({ row: test.each([[1]]) });\n",
      "lib/wrapper.ts": [
        'import { suite } from "./suite.ts";',
        "export const wrap = () => {",
        "  const { row } = suite();",
        "  return { wrapped: row };",
        "};",
      ].join("\n"),
      "lib/a.test.ts": [
        'import { wrap } from "./wrapper.ts";',
        'import { suite } from "./suite.ts";',
        "const { row } = suite();",
        "const { wrapped } = wrap();",
        'row("checks row %s of it", () => {});',
        'wrapped("wraps row %s of it", () => {});',
      ].join("\n"),
    });
    const titles = new TitleIndex(root);
    expect(titles.has("lib/a.test.ts", "checks row 1 of it")).toBe(true);
    expect(titles.has("lib/a.test.ts", "wraps row 1 of it")).toBe(true);
  });

  test("a key offered both plain and through .each reads its placeholders", () => {
    const root = repo({
      "lib/plain.ts": "export const plain = () => ({ row: test });\n",
      "lib/each.ts": "export const rows = () => ({ row: test.each([[1]]) });\n",
      "lib/a.test.ts": [
        'import "./plain.ts";',
        'import { rows } from "./each.ts";',
        "const { row } = rows();",
        'row("checks row %s of it", () => {});',
      ].join("\n"),
    });
    const titles = new TitleIndex(root);
    expect(titles.has("lib/a.test.ts", "checks row 1 of it")).toBe(true);
  });

  test("a test a callback in a block declares answers only under that block", () => {
    const root = repo({
      "lib/a.test.ts": [
        'describe("the first block", () => {});',
        'describe("the second block", () => {',
        '  ["one"].forEach(() => test("a callback\'s test", () => {}));',
        "});",
      ].join("\n"),
    });
    const titles = new TitleIndex(root);
    expect(
      titles.has("lib/a.test.ts", "the second block > a callback's test"),
    ).toBe(true);
    expect(
      titles.has("lib/a.test.ts", "the first block > a callback's test"),
    ).toBe(false);
  });

  test("sibling blocks never combine into a floating test's prefix", () => {
    const root = repo({
      "lib/a.test.ts": [
        'describe("the first block", () => {});',
        'describe("the second block", () => {',
        '  describe("the nested block", () => {});',
        "});",
        'export const suite = () => test("a shared case of note", () => {});',
      ].join("\n"),
    });
    const has = (name: string) =>
      new TitleIndex(root).has("lib/a.test.ts", name);
    expect(
      has("the second block > the nested block > a shared case of note"),
    ).toBe(true);
    expect(
      has("the first block > the second block > a shared case of note"),
    ).toBe(false);
  });

  test("reads a helper that calls a runner with a space, or only through an alias", () => {
    const root = repo({
      "lib/spaced.ts":
        'export const a = () => test\n  ("a spaced case of note", () => {});\n',
      "lib/alias.ts":
        'const run = test;\nexport const b = () => run("an aliased case of note", () => {});\n',
      "lib/a.test.ts": 'import "./spaced.ts";\nimport "./alias.ts";\n',
    });
    const titles = new TitleIndex(root);
    expect(titles.has("lib/a.test.ts", "a spaced case of note")).toBe(true);
    expect(titles.has("lib/a.test.ts", "an aliased case of note")).toBe(true);
  });

  test("a table-driven test answers under the rows its file writes", () => {
    const root = repo({
      "lib/a.test.ts": [
        'describe("the checker", () => {',
        '  for (const name of ["accepts a plain name", "refuses an empty name"])',
        "    test(name, () => {});",
        "});",
      ].join("\n"),
    });
    const titles = new TitleIndex(root);
    expect(
      titles.has("lib/a.test.ts", "the checker > refuses an empty name"),
    ).toBe(true);
    expect(
      titles.has("lib/a.test.ts", "the checker > a row nobody wrote"),
    ).toBe(false);
  });

  test("a table-driven test answers under the rows of the JSON its file imports", () => {
    const root = repo({
      "lib/cases.json": '[["passes", "accepts a synced catalog"]]\n',
      "lib/a.test.ts": [
        'import cases from "./cases.json";',
        "for (const [, label] of cases) test(String(label), () => {});",
      ].join("\n"),
    });
    const titles = new TitleIndex(root);
    expect(titles.has("lib/a.test.ts", "accepts a synced catalog")).toBe(true);
    expect(titles.has("lib/a.test.ts", "a label no row holds")).toBe(false);
  });

  test("reads a script's imports past its #! line, and refuses an import that does not parse", () => {
    const root = repo({
      "lib/suite.ts":
        '#!/usr/bin/env bun\nexport const suite = () => test("a shared case of note", () => {});\n',
      "lib/broken.ts": 'export const x = test("unclosed", () => {\n',
      "lib/a.test.ts": 'import { suite } from "./suite.ts";\nsuite();\n',
      "lib/b.test.ts": 'import "./broken.ts";\ntest("a test", () => {});\n',
    });
    const titles = new TitleIndex(root);
    expect(titles.has("lib/a.test.ts", "a shared case of note")).toBe(true);
    expect(() => titles.has("lib/b.test.ts", "a test")).toThrow(
      UnparsableSource,
    );
  });
});
