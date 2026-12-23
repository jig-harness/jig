import { expect, test } from "bun:test";
import { blankCode } from "./files.ts";

// Each case asserts the whole masked output, so a mask that removes prose or
// Markdown beyond the code range fails as surely as one that leaves code.
const expectBlanked = (cases: [string, string][]): void => {
  for (const [input, expected] of cases)
    expect({ input, out: blankCode(input) }).toEqual({ input, out: expected });
};

test("blankCode ends a GFM table when a list starts right after it", () => {
  expectBlanked([
    [
      "| a |\n| --- |\n| b |\n- `7 guides\n  total`\n",
      "| a |\n| --- |\n| b |\n-          \n        \n",
    ],
  ]);
});

test("blankCode rejects a GFM table when header and delimiter cell counts differ", () => {
  expectBlanked([
    [
      "a `b\n| 7 guides total ` |\n| --- | --- |\n",
      "a   \n                   |\n| --- | --- |\n",
    ],
    [
      "a `b\n| 7 guides total ` | c |\n| --- |\n",
      "a   \n                   | c |\n| --- |\n",
    ],
  ]);
});

test("blankCode parses a list item's own leaf blocks", () => {
  expectBlanked([
    // Heading on first line followed by an indented paragraph: two separate blocks.
    [
      "- # `Heading\n  7 guides total `\n",
      "- # `Heading\n  7 guides total `\n",
    ],
    // Indented `2.` cannot interrupt a paragraph in CommonMark, so the span stays open.
    ["- a `b\n  2. 7 guides total `\n", "- a   \n                     \n"],
  ]);
});

test("blankCode blanks fenced blocks in containers, indented code, and tricky spans", () => {
  expectBlanked([
    [
      "> ```\n> 7 guides total\n> ```\n> 8 guides total\n",
      ">    \n>               \n>    \n> 8 guides total\n",
    ],
    [
      "- item\n\n  ```ts 7 guides total\n  9 guides total\n  ```\n",
      "- item\n\n                      \n                \n     \n",
    ],
    [
      "    7 guides total\n\n8 guides total\n",
      "                  \n\n8 guides total\n",
    ],
    ["\\``7 guides total`\n", "\\`                \n"],
    ["\\\\``7 guides total``\n", "\\\\                  \n"],
    ["`7 guides total\\`\n", "                 \n"],
    ["`` `7 guides total` ``\n", "                      \n"],
    [
      "| `7 \\| guides total` |\n| --- |\n",
      "|                     |\n| --- |\n",
    ],
    ["_`7 guides total`_x\n", "_                _x\n"],
    [
      "foo\n    ```\n    7 guides total ```\n",
      "foo\n       \n                      \n",
    ],
  ]);
});

test("blankCode blanks fences that hold no body line", () => {
  expectBlanked([
    ["a\n\n~~~\n~~~\n\nb\n", "a\n\n   \n   \n\nb\n"],
    ["a\n\n```\n```\n\nb\n", "a\n\n   \n   \n\nb\n"],
    ["a\n\n```\n   \n```\n\nb\n", "a\n\n   \n   \n   \n\nb\n"],
    ["> ```\n> ```\n\nb\n", ">    \n>    \n\nb\n"],
  ]);
});

test("blankCode keeps the blockquote markers of a blanked quoted block", () => {
  // Without the markers the claim regexes would read `7 guides total` across
  // the blanked block.
  expectBlanked([
    [
      "7 guides\n\n> ```\n> x\n> ```\n\ntotal\n",
      "7 guides\n\n>    \n>  \n>    \n\ntotal\n",
    ],
  ]);
});

test("blankCode preserves line endings and line numbers across LF, CRLF, and CR", () => {
  for (const eol of ["\n", "\r\n", "\r"]) {
    const input = `one \`7${eol}guides\` two${eol}~~~${eol}9 guides${eol}~~~${eol}three${eol}`;
    const out = blankCode(input);
    expect(out.split(eol)).toHaveLength(input.split(eol).length);
    expect(out).not.toContain("7");
    expect(out).not.toContain("guides");
    expect(out).toContain("one ");
    expect(out).toContain(" two");
    expect(out).toContain("three");
  }
});

test("blankCode keeps structural lines outside code while blanking matching lines inside nested fences", () => {
  const input =
    "---\n\n````\n---\n```\n7 guides total\n````\n    9 guides total\n8 guides total\n";
  const out = blankCode(input);
  expect(out.split("\n")).toHaveLength(input.split("\n").length);
  expect(out.startsWith("---\n")).toBe(true);
  expect(out).not.toContain("7 guides total");
  expect(out).not.toContain("9 guides total");
  expect(out).toContain("8 guides total");
});

test("blankCode marks files that already contain Private Use Area characters", () => {
  const input = "intro \uE000\uE001 `7 guides total` 8 guides total\n";
  const out = blankCode(input);
  expect(out).not.toContain("7 guides total");
  expect(out).toContain("8 guides total");
  expect(out).toContain("\uE000\uE001");
});

test("blankCode masks inline code in shortcut, collapsed, and reference-labeled links", () => {
  expectBlanked([
    [
      "[`7 guides total`]\n\n[`7 guides total`]: https://example.com\n",
      "[                ]\n\n[                ]: https://example.com\n",
    ],
    [
      "[`7 guides total`][]\n\n[`7 guides total`]: https://example.com\n",
      "[                ][]\n\n[                ]: https://example.com\n",
    ],
    [
      '[`7 guides\ntotal`]\n\n[`7 GUIDES TOTAL`]: https://example.com "Title"\n',
      '[         \n      ]\n\n[                ]: https://example.com "Title"\n',
    ],
    [
      "[`7 guides total`] and [`7 guides total`][]\n\n[`7 guides total`]: <https://example.com>\n",
      "[                ] and [                ][]\n\n[                ]: <https://example.com>\n",
    ],
    [
      "> [`7 guides total`]\n>\n> [`7 guides total`]: https://example.com\n",
      "> [                ]\n>\n> [                ]: https://example.com\n",
    ],
    [
      "```\n[`fake`]: https://example.com\n```\n[`fake`]\n",
      "   \n                             \n   \n[      ]\n",
    ],
    [
      "[7 guides total]: https://example.com\n",
      "[7 guides total]: https://example.com\n",
    ],
    [
      "[`7 guides total`][`7 guides total`]\n\n[`7 guides total`]: https://example.com\n",
      "[                ][                ]\n\n[                ]: https://example.com\n",
    ],
    [
      "a `b\n[`x`]: https://example.com\n`\n",
      "a   \n  x                       \n \n",
    ],
    [
      '[`7 guides total`]\n\n[`7 guides total`]: https://example.com\n  "Line 1\n  Line 2"\n',
      '[                ]\n\n[                ]: https://example.com\n  "Line 1\n  Line 2"\n',
    ],
    [
      "[`7 guides \\] total`]\n\n[`7 guides \\] total`]: https://example.com\n",
      "[                   ]\n\n[                   ]: https://example.com\n",
    ],
  ]);
});

test("blankCode masks all spans after 100 shortcut or collapsed code-labeled references", () => {
  for (const suffix of ["", "[]"]) {
    const refs = Array.from(
      { length: 100 },
      (_, i) =>
        `[\`item ${i}\`]${suffix}\n\n[\`item ${i}\`]: https://example.com/${i}\n`,
    ).join("\n");
    const input = `${refs}\n\`7 guides total\`\n`;
    const out = blankCode(input);
    expect(out.split("\n")).toHaveLength(input.split("\n").length);
    expect(out).not.toContain("item 0");
    expect(out).not.toContain("item 99");
    expect(out).not.toContain("7 guides total");
    expect(out).toContain("https://example.com/99");
  }
});

test("blankCode preserves source mapping through Unicode case folding, full reference labels, and 999-byte labels", () => {
  const maxLabel = `\`7 guides total\` ${"x".repeat(982)}`;
  const maxLabelShortSpan = `\`a\` ${"x".repeat(995)}`;
  const maxLabelCaseFold = `Straße \`7 guides total\` ${"x".repeat(974)}`;
  const maxLabelCaseFoldDef = `STRASSE \`7 guides total\` ${"x".repeat(974)}`;
  const maxLabelBytes = `\`7 guides total\` ${"é".repeat(490)}xx`;
  expectBlanked([
    [
      "[Straße `7 guides total`]\n\n[STRASSE `7 guides total`]: /test\n",
      "[Straße                 ]\n\n[STRASSE                 ]: /test\n",
    ],
    [
      "[STRASSE `7 guides total`]\n\n[Straße `7 guides total`]: /test\n",
      "[STRASSE                 ]\n\n[Straße                 ]: /test\n",
    ],
    [
      "[ẞ `7 guides total`]\n\n[ss `7 guides total`]: /test\n",
      "[ẞ                 ]\n\n[ss                 ]: /test\n",
    ],
    [
      "[ς `7 guides total`]\n\n[Σ `7 guides total`]: /test\n",
      "[ς                 ]\n\n[Σ                 ]: /test\n",
    ],
    [
      "[ﬁ `7 guides total`]\n\n[FI `7 guides total`]: /test\n",
      "[ﬁ                 ]\n\n[FI                 ]: /test\n",
    ],
    [
      "[example][`7 guides total`]\n\n[`7 guides total`]: /test\n",
      "[example][                ]\n\n[                ]: /test\n",
    ],
    [
      "[7 guides total][`7 guides total`]\n\n[`7 guides total`]: /test\n",
      "[7 guides total][                ]\n\n[                ]: /test\n",
    ],
    [
      "[example][Straße `7 guides total`]\n\n[STRASSE `7 guides total`]: /test\n",
      "[example][Straße                 ]\n\n[STRASSE                 ]: /test\n",
    ],
    [
      "[example][`7 guides total`]\n\n[`7 guides total`]: /test\n\n`foo`\n",
      "[example][                ]\n\n[                ]: /test\n\n     \n",
    ],
    [
      `[${maxLabel}]\n\n[${maxLabel}]: /test\n`,
      `[                 ${"x".repeat(982)}]\n\n[                 ${"x".repeat(982)}]: /test\n`,
    ],
    [
      `[${maxLabel}][]\n\n[${maxLabel}]: /test\n`,
      `[                 ${"x".repeat(982)}][]\n\n[                 ${"x".repeat(982)}]: /test\n`,
    ],
    [
      `[example][${maxLabel}]\n\n[${maxLabel}]: /test\n`,
      `[example][                 ${"x".repeat(982)}]\n\n[                 ${"x".repeat(982)}]: /test\n`,
    ],
    [
      `[${maxLabelShortSpan}]\n\n[${maxLabelShortSpan}]: /test\n`,
      `[    ${"x".repeat(995)}]\n\n[    ${"x".repeat(995)}]: /test\n`,
    ],
    [
      `[${maxLabelCaseFold}]\n\n[${maxLabelCaseFoldDef}]: /test\n`,
      `[Straße                  ${"x".repeat(974)}]\n\n[STRASSE                  ${"x".repeat(974)}]: /test\n`,
    ],
    [
      `[${maxLabelBytes}]\n\n[${maxLabelBytes}]: /test\n`,
      `[                 ${"é".repeat(490)}xx]\n\n[                 ${"é".repeat(490)}xx]: /test\n`,
    ],
    // Near-misses: raw HTML is not a reference definition or link, and its text stays.
    [
      "<div>\n[`7 guides total`]: /test\n</div>\n",
      "<div>\n[`7 guides total`]: /test\n</div>\n",
    ],
    [
      "<div>\n[example][`7 guides total`]\n</div>\n\n[`7 guides total`]: /test\n",
      "<div>\n[example][`7 guides total`]\n</div>\n\n[                ]: /test\n",
    ],
    // A 1000-byte label exceeds CommonMark's limit so Bun renders the code span literally.
    [
      `[\`7 guides total\` ${"x".repeat(983)}]\n\n[\`7 guides total\` ${"x".repeat(983)}]: /test\n`,
      `[                 ${"x".repeat(983)}]\n\n[                 ${"x".repeat(983)}]: /test\n`,
    ],
  ]);
});
