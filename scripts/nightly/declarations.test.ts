import { describe, expect, test } from "bun:test";
import {
  declarations,
  type Kind,
  offeredRunners,
  parse,
  type RunnerKeys,
  UnparsableSource,
} from "./declarations.ts";

/** The declarations of `lines`, each as its kind, its chain's texts and whether it floats. */
const read = (lines: string[], runnerKeys: RunnerKeys = new Map()) =>
  declarations(parse(lines.join("\n")), runnerKeys).map((d) => ({
    kind: d.kind,
    chain: d.chain.map((title) =>
      title.among ? "(computed)" : (title.pattern?.source ?? title.text),
    ),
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

  test("keeps each declaration's blocks, and floats one in a function that is no block's body inside the blocks that hold it", () => {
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
      {
        kind: "test",
        chain: ["the outer block", "a helper's test"],
        floating: true,
      },
      { kind: "block", chain: ["a shared block"], floating: true },
      {
        kind: "test",
        chain: ["a shared block", "a shared test"],
        floating: true,
      },
      top("block", "(computed)"),
      top("test", "(computed)", "under a title no literal spells"),
    ]);
  });

  test("a computed title may take any string literal of its own file", () => {
    const [declared] = declarations(
      parse(
        [
          'const rows = [["accepts a plain name"], ["refuses an empty name"]];',
          "for (const [name] of rows) test(name, () => {});",
        ].join("\n"),
      ),
    );
    const title = declared?.chain[0];
    expect(title?.among?.has("refuses an empty name")).toBe(true);
    expect(title?.among?.has("a name no row holds")).toBe(false);
  });

  test("printf and field placeholders are placeholders only under .each", () => {
    expect(
      read([
        'it("honours $DRIVE_PR_QUOTA_MAX_SLEEP_SEC as written", () => {});',
        'test.each([[1]])("checks row %p of the table", () => {});',
      ]),
    ).toEqual([
      top("test", "honours $DRIVE_PR_QUOTA_MAX_SLEEP_SEC as written"),
      top("test", "^checks row [^]* of the table$"),
    ]);
  });

  test("a runner made through .each keeps its placeholders, and making one declares nothing", () => {
    expect(
      read([
        "const row = (test.each(rows) as Runner);",
        "const gated = it.skipIf(offline);",
        'row("checks row %s of it", () => {});',
        'gated("a gated test of note", () => {});',
      ]),
    ).toEqual([
      top("test", "^checks row [^]* of it$"),
      top("test", "a gated test of note"),
    ]);
  });

  test("reads every .each format, %% as a percent sign, and a tagged table", () => {
    expect(
      read([
        'test.each(rows)("covers 100%% of the table", () => {});',
        'test.each(rows)("row %O at %$ and $# of it", () => {});',
        "test.each`\n  a\n  $" + '{1}\n`("a tagged row $a of note", () => {});',
      ]),
    ).toEqual([
      top("test", "covers 100% of the table"),
      top("test", "^row [^]* at [^]* and [^]* of it$"),
      top("test", "^a tagged row [^]* of note$"),
    ]);
  });

  test("a runner taken from another file's object declares, by the key it was offered under", () => {
    const suite = parse(
      "export const suite = () => ({ browserIt: hasBrowser ? it : it.skip, other: 1 });",
    );
    expect([...offeredRunners(suite)]).toEqual([
      ["browserIt", { kind: "test", each: false }],
    ]);
    const lines = [
      "const { browserIt, other: renamed } = await suite();",
      'browserIt("opens the card on a tap", async () => {});',
      'renamed("not a runner", () => {});',
    ];
    expect(read(lines)).toEqual([]);
    expect(read(lines, offeredRunners(suite))).toEqual([
      top("test", "opens the card on a tap"),
    ]);
    expect([...parse(lines.join("\n")).destructures]).toEqual([
      "browserIt",
      "other",
    ]);
  });

  test("a title made mostly of placeholders is read as computed, taking only its file's strings", () => {
    expect(
      read([
        'const rows = [["a first row of note", 1]];',
        "test.each(rows)(`%s`, () => {});",
      ]),
    ).toEqual([top("test", "(computed)")]);
  });

  test("a source that does not parse is refused, not read as declaring nothing", () => {
    expect(() => parse('test("unclosed", () => {')).toThrow(UnparsableSource);
  });
});
