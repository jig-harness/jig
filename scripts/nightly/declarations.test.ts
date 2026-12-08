import { describe, expect, test } from "bun:test";
import {
  declarations,
  type Kind,
  parse,
  UnparsableSource,
} from "./declarations.ts";

/** The declarations of `lines`, each as its kind, its chain's texts and whether it floats. */
const read = (lines: string[], runnerKeys = new Map<string, Kind>()) =>
  declarations(parse(lines.join("\n")), runnerKeys).map((d) => ({
    kind: d.kind,
    chain: d.chain.map((title) => title.pattern?.source ?? title.text),
    floating: d.floating,
  }));

const top = (kind: Kind, ...chain: string[]) => ({
  kind,
  chain,
  floating: false,
});

describe("reading what a source declares", () => {
  test("reads the titles of declarations only, quoted and template, unescaped, and skips comments", () => {
    expect(
      read([
        "// test('a commented-out title', () => {});",
        '/* describe("not a block either", () => {}); */',
        "test('it\\'s escaped', () => {});",
        'test("say \\"hi\\"", () => {});',
        "test(`a $" + "{kind} case of note`, () => {});",
        'const fixture = "a string that only looks like a title";',
        'expect(run()).toBe("an assertion\'s expected text");',
      ]),
    ).toEqual([
      top("test", "it's escaped"),
      top("test", 'say "hi"'),
      top("test", "^a [^]* case of note$"),
    ]);
  });

  test("decodes the escapes of the language, not just the quotes", () => {
    expect(
      read([
        'test("\\u0061 \\x62 \\u{63} \\u{1F600}!", () => {});',
        "test('line\\\ncontinued', () => {});",
      ]),
    ).toEqual([top("test", "a b c \u{1F600}!"), top("test", "linecontinued")]);
  });

  test("reads the modifiers of a declarer and the names a file binds to one", () => {
    expect(
      read([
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
      ]),
    ).toEqual([
      top("block", "an aliased block"),
      top("test", "an aliased test"),
      top("test", "a platform-bound test"),
      top("test", "a test bound twice over"),
      top("block", "^each block row [^]*$"),
      top("test", "a test still to write"),
    ]);
  });

  test("keeps each declaration's blocks, and floats one in a function that is no block's body", () => {
    expect(
      read([
        'describe("the outer block", () => {',
        '  test("the inner test", () => {});',
        '  const helper = () => test("a helper\'s test", () => {});',
        "  helper();",
        "});",
        "export function suite() {",
        '  describe("a shared block", () => {',
        '    it("a shared test", () => {});',
        "  });",
        "}",
        "describe(computedTitle(), () => {",
        '  test("under a title no literal spells", () => {});',
        "});",
      ]),
    ).toEqual([
      top("block", "the outer block"),
      top("test", "the outer block", "the inner test"),
      { kind: "test", chain: ["a helper's test"], floating: true },
      { kind: "block", chain: ["a shared block"], floating: true },
      {
        kind: "test",
        chain: ["a shared block", "a shared test"],
        floating: true,
      },
    ]);
  });

  test("a runner taken from another file's object declares, by the key it was offered under", () => {
    const suite = parse(
      "export const suite = () => ({ browserIt: hasBrowser ? it : it.skip, other: 1 });",
    );
    expect([...suite.runnerKeys]).toEqual([["browserIt", "test"]]);
    const lines = [
      "const { browserIt, other: renamed } = await suite();",
      'browserIt("opens the card on a tap", async () => {});',
      'renamed("not a runner", () => {});',
    ];
    expect(read(lines)).toEqual([]);
    expect(read(lines, suite.runnerKeys)).toEqual([
      top("test", "opens the card on a tap"),
    ]);
    expect([...parse(lines.join("\n")).destructures]).toEqual([
      "browserIt",
      "other",
    ]);
  });

  test("a title made mostly of placeholders declares nothing", () => {
    expect(read(["test(`$" + "{a}: $" + "{b}`, () => {});"])).toEqual([]);
  });

  test("a source that does not parse is refused, not read as declaring nothing", () => {
    expect(() => parse('test("unclosed", () => {')).toThrow(UnparsableSource);
  });
});
