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

/** Asserts which recorded names the index answers for `lib/a.test.ts`. */
function expectAnswers(
  files: Record<string, string>,
  { found = [], missing = [] }: { found?: string[]; missing?: string[] },
): void {
  const titles = new TitleIndex(repo(files));
  const answers = [...found, ...missing].map(
    (name) => `${name}: ${titles.has("lib/a.test.ts", name)}`,
  );
  expect(answers).toEqual([
    ...found.map((name) => `${name}: true`),
    ...missing.map((name) => `${name}: false`),
  ]);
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
    expectAnswers(
      {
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
      },
      {
        found: ["a test that still exists"],
        missing: ["a removed test of note", "a test named only in data"],
      },
    );
  });

  test("finds titles in the test file and what it imports, placeholders included", () => {
    expectAnswers(
      {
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
      },
      {
        found: [
          "a browser is available where one is required",
          'outer > block > each row {"pr":1} is checked',
          "outer > block > names 1 in its title",
          "outer > block > (unnamed)",
          "(unnamed)",
        ],
        missing: [
          "outer > block > a renamed test",
          "another block > each row 1 is checked",
        ],
      },
    );
  });

  test("a name's last title is a test's and the titles before it blocks'", () => {
    expectAnswers(
      {
        "lib/a.test.ts": [
          'describe("the outer block", () => {',
          '  test("the inner test", () => {});',
          "});",
        ].join("\n"),
      },
      {
        found: [
          "the outer block > the inner test",
          "the outer block > (unnamed)",
        ],
        missing: [
          "the inner test > the outer block",
          "the outer block",
          "the inner test > (unnamed)",
        ],
      },
    );
  });

  test("a test moved to another block no longer answers to its old name", () => {
    expectAnswers(
      {
        "lib/a.test.ts": [
          'describe("the first block", () => {});',
          'describe("the second block", () => {',
          '  test("the moved test", () => {});',
          "});",
        ].join("\n"),
      },
      {
        found: ["the second block > the moved test"],
        missing: ["the first block > the moved test", "the moved test"],
      },
    );
  });

  test("a shared suite's test answers under the blocks of the file that calls it", () => {
    expectAnswers(
      {
        "lib/suite.ts":
          'export const suite = () => test("a shared case of note", () => {});\n',
        "lib/a.test.ts": [
          'import { suite } from "./suite.ts";',
          'describe("the calling block", () => suite());',
        ].join("\n"),
      },
      {
        found: ["the calling block > a shared case of note"],
        missing: ["an unknown block > a shared case of note"],
      },
    );
  });

  test("a runner a suite returns declares the tests of the file that destructures it", () => {
    expectAnswers(
      {
        "lib/suite.ts":
          "export const suite = async () => ({ browserIt: hasBrowser ? it : it.skip });\n",
        "lib/a.test.ts": [
          'import { suite } from "./suite.ts";',
          "const { browserIt } = await suite();",
          'describe("the card", () => {',
          '  browserIt("opens on a tap of its own space", async () => {});',
          "});",
        ].join("\n"),
      },
      { found: ["the card > opens on a tap of its own space"] },
    );
  });

  test("reads a helper that only calls a runner it destructures", () => {
    expectAnswers(
      {
        "lib/suite.ts":
          "export const suite = () => ({ browserIt: hasBrowser ? it : it.skip });\n",
        "lib/cases.ts": [
          'import { suite } from "./suite.ts";',
          "const { browserIt } = suite();",
          'browserIt("a case the helper declares", () => {});',
        ].join("\n"),
        "lib/a.test.ts": 'import "./cases.ts";\n',
      },
      { found: ["a case the helper declares"] },
    );
  });

  test("follows a runner a wrapper forwards under another key", () => {
    expectAnswers(
      {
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
      },
      { found: ["a case through the wrapper"] },
    );
  });

  test("a runner offered through .each keeps its placeholders across files and wrappers", () => {
    expectAnswers(
      {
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
      },
      { found: ["checks row 1 of it", "wraps row 1 of it"] },
    );
  });

  test("a key offered both plain and through .each reads its placeholders", () => {
    expectAnswers(
      {
        "lib/plain.ts": "export const plain = () => ({ row: test });\n",
        "lib/each.ts":
          "export const rows = () => ({ row: test.each([[1]]) });\n",
        "lib/a.test.ts": [
          'import "./plain.ts";',
          'import { rows } from "./each.ts";',
          "const { row } = rows();",
          'row("checks row %s of it", () => {});',
        ].join("\n"),
      },
      { found: ["checks row 1 of it"] },
    );
  });

  test("a test a callback in a block declares answers only under that block", () => {
    expectAnswers(
      {
        "lib/a.test.ts": [
          'describe("the first block", () => {});',
          'describe("the second block", () => {',
          '  ["one"].forEach(() => test("a callback\'s test", () => {}));',
          "});",
        ].join("\n"),
      },
      {
        found: ["the second block > a callback's test"],
        missing: ["the first block > a callback's test"],
      },
    );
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
    expectAnswers(
      {
        "lib/spaced.ts":
          'export const a = () => test\n  ("a spaced case of note", () => {});\n',
        "lib/alias.ts":
          'const run = test;\nexport const b = () => run("an aliased case of note", () => {});\n',
        "lib/a.test.ts": 'import "./spaced.ts";\nimport "./alias.ts";\n',
      },
      { found: ["a spaced case of note", "an aliased case of note"] },
    );
  });

  test("a table-driven test answers under the rows its file writes", () => {
    expectAnswers(
      {
        "lib/a.test.ts": [
          'describe("the checker", () => {',
          '  for (const name of ["accepts a plain name", "refuses an empty name"])',
          "    test(name, () => {});",
          "});",
        ].join("\n"),
      },
      {
        found: ["the checker > refuses an empty name"],
        missing: ["the checker > a row nobody wrote"],
      },
    );
  });

  test("a table-driven test answers under the rows of the JSON its file imports", () => {
    expectAnswers(
      {
        "lib/cases.json": '[["passes", "accepts a synced catalog"]]\n',
        "lib/a.test.ts": [
          'import cases from "./cases.json";',
          "for (const [, label] of cases) test(String(label), () => {});",
        ].join("\n"),
      },
      {
        found: ["accepts a synced catalog"],
        missing: ["a label no row holds"],
      },
    );
  });

  test("reads a script's imports past its #! line, resolves own-file tests first, and refuses an unparsable import on fallback", () => {
    const root = repo({
      "lib/suite.ts":
        '#!/usr/bin/env bun\nexport const suite = () => test("a shared case of note", () => {});\n',
      "lib/broken.ts": 'export const x = test("unclosed", () => {\n',
      "lib/a.test.ts": 'import { suite } from "./suite.ts";\nsuite();\n',
      "lib/b.test.ts": 'import "./broken.ts";\ntest("a test", () => {});\n',
    });
    const titles = new TitleIndex(root);
    expect(titles.has("lib/a.test.ts", "a shared case of note")).toBe(true);
    expect(titles.has("lib/b.test.ts", "a test")).toBe(true);
    expect(() => titles.has("lib/b.test.ts", "a test not in b")).toThrow(
      UnparsableSource,
    );
    expect(() =>
      new TitleIndex(root, { prefilter: false }).has("lib/b.test.ts", "a test"),
    ).toThrow(UnparsableSource);
  });

  test("expands imports one depth at a time and keeps reached files before descending further", () => {
    const root = repo({
      "lib/deep-broken.ts": 'export const x = test("unclosed", () => {\n',
      "lib/suite.ts": [
        'import "./deep-broken.ts";',
        "export const suite = () => {",
        '  test("first shared case of note", () => {});',
        '  test("second shared case of note", () => {});',
        "};",
      ].join("\n"),
      "lib/a.test.ts": 'import { suite } from "./suite.ts";\nsuite();\n',
    });
    const titles = new TitleIndex(root);
    expect(titles.has("lib/a.test.ts", "first shared case of note")).toBe(true);
    expect(titles.has("lib/a.test.ts", "second shared case of note")).toBe(
      true,
    );
    expect(() => titles.has("lib/a.test.ts", "a missing case")).toThrow(
      UnparsableSource,
    );
  });

  test("does not short-circuit a percent title before checking deeper .each runner upgrades", () => {
    const root = repo({
      "lib/each.ts": "export const rows = () => ({ row: test.each([[1]]) });\n",
      "lib/plain.ts": [
        'import "./each.ts";',
        "export const plain = () => ({ row: test });",
      ].join("\n"),
      "lib/a.test.ts": [
        'import { plain } from "./plain.ts";',
        "const { row } = plain();",
        'row("covers 100%% of the table", () => {});',
      ].join("\n"),
    });
    const prefiltered = new TitleIndex(root);
    const unfiltered = new TitleIndex(root, { prefilter: false });
    expect(prefiltered.has("lib/a.test.ts", "covers 100% of the table")).toBe(
      true,
    );
    expect(prefiltered.has("lib/a.test.ts", "covers 100%% of the table")).toBe(
      false,
    );
    expect(unfiltered.has("lib/a.test.ts", "covers 100% of the table")).toBe(
      true,
    );
    expect(unfiltered.has("lib/a.test.ts", "covers 100%% of the table")).toBe(
      false,
    );
  });

  test("does not short-circuit a dollar title before checking deeper .each runner upgrades", () => {
    const root = repo({
      "lib/each.ts": "export const rows = () => ({ row: test.each([[1]]) });\n",
      "lib/plain.ts": [
        'import "./each.ts";',
        "export const plain = () => ({ row: test });",
        'export const named = () => test("costs $5 in the deeper case", () => {});',
      ].join("\n"),
      "lib/a.test.ts": [
        'import { plain } from "./plain.ts";',
        "const { row } = plain();",
        `row(\`costs $a \${1}\`, () => {});`,
      ].join("\n"),
    });
    const prefiltered = new TitleIndex(root);
    const unfiltered = new TitleIndex(root, { prefilter: false });
    expect(prefiltered.has("lib/a.test.ts", "costs $a 1")).toBe(false);
    expect(
      prefiltered.has("lib/a.test.ts", "costs $5 in the deeper case"),
    ).toBe(true);
    expect(unfiltered.has("lib/a.test.ts", "costs $a 1")).toBe(false);
    expect(unfiltered.has("lib/a.test.ts", "costs $5 in the deeper case")).toBe(
      true,
    );
  });
});
