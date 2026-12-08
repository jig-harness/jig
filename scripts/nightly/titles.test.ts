import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declaredTitles, TitleIndex, UnparsableSource } from "./titles.ts";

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
  test("reads the titles of declarations only, quoted and template, unescaped, and skips comments", () => {
    const found = declaredTitles(
      [
        "// test('a commented-out title', () => {});",
        '/* describe("not a block either", () => {}); */',
        "test('it\\'s escaped', () => {});",
        'test("say \\"hi\\"", () => {});',
        "test(`a $" + "{kind} case of note`, () => {});",
        'describe("the outer block", () => {});',
        'const fixture = "a string that only looks like a title";',
        'expect(run()).toBe("an assertion\'s expected text");',
      ].join("\n"),
    );
    expect([...found.tests.plain]).toEqual(["it's escaped", 'say "hi"']);
    expect(found.tests.patterns.map(String)).toEqual([
      "/^a [^]* case of note$/",
    ]);
    expect([...found.blocks.plain]).toEqual(["the outer block"]);
  });

  test("decodes the escapes of the language, not just the quotes", () => {
    const found = declaredTitles(
      [
        'test("\\u0061 \\x62 \\u{63} \\u{1F600}!", () => {});',
        "test('line\\\ncontinued', () => {});",
      ].join("\n"),
    );
    expect([...found.tests.plain]).toEqual([
      "a b c \u{1F600}!",
      "linecontinued",
    ]);
  });

  test("reads the modifiers of a declarer and the names a file binds to one", () => {
    const found = declaredTitles(
      [
        'import { test as check, describe as group } from "bun:test";',
        'const localTest = process.platform === "win32" ? test.skip : test;',
        "const later = localTest;",
        'group("an aliased block", () => {});',
        'check("an aliased test", () => {});',
        'localTest("a platform-bound test", () => {});',
        'later.skipIf(true)("a test bound twice over", () => {});',
        'describe.each([[1]])("each block row %p", () => {});',
        'it.todo("a test still to write");',
        'helper("a helper that declares nothing", () => {});',
        'test.prototype("a property that is no modifier");',
      ].join("\n"),
    );
    expect([...found.blocks.plain]).toEqual(["an aliased block"]);
    expect(found.blocks.patterns.map(String)).toEqual([
      "/^each block row [^]*$/",
    ]);
    expect([...found.tests.plain]).toEqual([
      "an aliased test",
      "a platform-bound test",
      "a test bound twice over",
      "a test still to write",
    ]);
  });

  test("a title made mostly of placeholders matches nothing", () => {
    expect(
      declaredTitles("test(`$" + "{a}: $" + "{b}`, () => {});").tests.patterns,
    ).toEqual([]);
  });

  test("a source that does not parse is refused, not read as declaring nothing", () => {
    expect(() => declaredTitles('test("unclosed", () => {')).toThrow(
      UnparsableSource,
    );
  });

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
});
