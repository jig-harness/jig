import { expect, test } from "bun:test";
import { blankCode } from "./files.ts";
import {
  diffFaults,
  generateDifferentialDocs,
} from "./test-helpers/blank-code-differential.ts";
import { openThreadClock } from "./test-helpers/thread-clock.ts";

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

test("blankCode handles Private Use Area characters, UTF-8 BOM, astral Unicode, and NUL", () => {
  const allBmpPua = Array.from({ length: 0xf8ff - 0xe000 + 1 }, (_, i) =>
    String.fromCharCode(0xe000 + i),
  ).join("");
  const input = `${allBmpPua} \`7 guides total\` 8 guides total\n`;
  const out = blankCode(input);
  expect(out).toHaveLength(input.length);
  expect(out).not.toContain("7 guides total");
  expect(out).toContain("8 guides total");
  expect(out.startsWith(allBmpPua)).toBe(true);

  expectBlanked([
    ["\uFEFF`7 guides total` 8 guides\n", "\uFEFF                 8 guides\n"],
    ["[\uFEFF`7 guides`]: /u\n", "[\uFEFF          ]: /u\n"],
    ["🎉 `7 guides` 🚀\n", "🎉            🚀\n"],
    ["a\0b `7 guides` c\n", "a\0b            c\n"],
  ]);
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
      "[`7 guides total`]\n\n[`7 guides total`]: https://example.com\n\n`foo`\n",
      "[                ]\n\n[                ]: https://example.com\n\n     \n",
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

test("blankCode preserves source mapping through Unicode case folding, full reference labels, and 999-character labels", () => {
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
    [
      "<div>\n[`7 guides total`]: /test\n</div>\n",
      "<div>\n[`7 guides total`]: /test\n</div>\n",
    ],
    [
      "<div>\n[example][`7 guides total`]\n</div>\n\n[`7 guides total`]: /test\n",
      "<div>\n[example][`7 guides total`]\n</div>\n\n[                ]: /test\n",
    ],
    // A 1000-ASCII-character label exceeds CommonMark's 999-character limit so its code span renders literally.
    [
      `[\`7 guides total\` ${"x".repeat(983)}]\n\n[\`7 guides total\` ${"x".repeat(983)}]: /test\n`,
      `[                 ${"x".repeat(983)}]\n\n[                 ${"x".repeat(983)}]: /test\n`,
    ],
    // Multi-byte UTF-8 labels beyond 999 bytes still parse as definitions up to micromark's
    // 999-UTF-16-code-unit limit (500 BMP chars = 1,000 bytes; 499 emoji = 998 UTF-16 units = 1,996 bytes),
    // so quoted title backticks stay intact rather than falling back to a paragraph code span.
    [
      `[${"é".repeat(500)}]: /u "title \`code\`"\n`,
      `[${"é".repeat(500)}]: /u "title \`code\`"\n`,
    ],
    [
      `[${"🎉".repeat(499)}]: /u "title \`code\`"\n`,
      `[${"🎉".repeat(499)}]: /u "title \`code\`"\n`,
    ],
    // Upstream micromark-factory-label counts UTF-16 code units (500 emoji = 1,000 UTF-16 units),
    // matching Bun.markdown/md4c; this pins the vendored boundary verbatim without a local fork.
    [
      `[${"🎉".repeat(500)}]: /u "title \`code\`"\n`,
      `[${"🎉".repeat(500)}]: /u "title       "\n`,
    ],
  ]);
});

test("blankCode masks every code span of 999-character labels padded with punctuation or spaces", () => {
  const head = "`a` `a` `a` `a` `7 guides total`";
  const dotLabel = `${head}${".".repeat(999 - head.length)}`;
  const dotBlank = `${" ".repeat(head.length)}${".".repeat(999 - head.length)}`;
  const spaceHead = "`a`";
  const spaceLabel = `${spaceHead}${" ".repeat(999 - spaceHead.length)}`;
  const spaceBlank = `${" ".repeat(spaceHead.length)}${" ".repeat(999 - spaceHead.length)}`;
  const html = "<div>\n`7 guides total`\n</div>\n\n";
  const span = "`7 guides total`";
  const htmlLabel = `${span}${".".repeat(999 - span.length)}`;
  const htmlBlank = `${" ".repeat(span.length)}${".".repeat(999 - span.length)}`;
  expectBlanked([
    [
      `[${dotLabel}]\n\n[${dotLabel}]: /test\n`,
      `[${dotBlank}]\n\n[${dotBlank}]: /test\n`,
    ],
    [
      `[${dotLabel}][]\n\n[${dotLabel}]: /test\n`,
      `[${dotBlank}][]\n\n[${dotBlank}]: /test\n`,
    ],
    [
      `[${dotLabel}]: /test\n\n[${dotLabel}]\n`,
      `[${dotBlank}]: /test\n\n[${dotBlank}]\n`,
    ],
    [
      `[${dotLabel}]: /test\n\n[${dotLabel}][]\n`,
      `[${dotBlank}]: /test\n\n[${dotBlank}][]\n`,
    ],
    [
      `[click][${dotLabel}]\n\n[${dotLabel}]\n\n[${dotLabel}]: /test\n`,
      `[click][${dotBlank}]\n\n[${dotBlank}]\n\n[${dotBlank}]: /test\n`,
    ],
    [`[${spaceLabel}]: /test\n`, `[${spaceBlank}]: /test\n`],
    [
      `[click][${spaceLabel}]\n\n[${spaceLabel}]: /test\n`,
      `[click][${spaceBlank}]\n\n[${spaceBlank}]: /test\n`,
    ],
    [
      `${html}[${htmlLabel}]\n\n[${htmlLabel}]: /test\n`,
      `${html}[${htmlBlank}]\n\n[${htmlBlank}]: /test\n`,
    ],
    [
      `${html}[${htmlLabel}][]\n\n[${htmlLabel}]: /test\n`,
      `${html}[${htmlBlank}][]\n\n[${htmlBlank}]: /test\n`,
    ],
  ]);
});

test("blankCode masks fence-like inline spans and keeps fence-shaped prose above indented code", () => {
  expectBlanked([
    ["    code\n```a `` b\n|  ``` c\n", "        \n         \n       c\n"],
    ["* ```a`b``` c\n\n~~~\nx\n~~~\n", "*           c\n\n   \n \n   \n"],
    ["- ```b`c\n>     code\n", "- ```b`c\n>         \n"],
    ["- > a\n      ``` b\n>     code\n", "- > a\n      ``` b\n>         \n"],
  ]);
});

test("blankCode blanks all fenced blocks when empty and nested fences repeat past 64 blocks", () => {
  const blocks = Array.from(
    { length: 20 },
    (_, i) => `\`\`\`ts\n7 guides total ${i}\n\`\`\`\n`,
  ).join("\n");
  for (const input of [
    `\`\`\`\n\`\`\`\n\n${blocks}`,
    `${blocks}\n\`\`\`\n\`\`\`\n`,
    Array.from({ length: 25 }, () => "```\n```\n").join("\n"),
  ]) {
    const out = blankCode(input);
    expect(out.split("\n")).toHaveLength(input.split("\n").length);
    expect(out).not.toContain("7 guides total");
    expect(out).not.toContain("```");
  }

  // 5 KiB nested-fence document that previously exhausted the 64-render PUA ceiling.
  const nested5k =
    "```\n```\n\n````md\n```\ninner\n```\n````\n\n~~~\nbody\n~~~\n\n".repeat(
      100,
    );
  const out5k = blankCode(nested5k);
  expect(out5k).toHaveLength(nested5k.length);
  expect(out5k.split("\n")).toHaveLength(nested5k.split("\n").length);
  expect(out5k).not.toContain("inner");
  expect(out5k).not.toContain("body");
  expect(out5k).not.toContain("```");
  expect(out5k).not.toContain("~~~");
});

test("blankCode masks full reference labels when link text holds brackets, code spans, or over 999 characters", () => {
  const longText = "x".repeat(1005);
  expectBlanked([
    [
      "[![alt](img.png)][`7 guides total`]\n\n[`7 guides total`]: /test\n",
      "[![alt](img.png)][                ]\n\n[                ]: /test\n",
    ],
    [
      "[see `a[0]`][`7 guides total`]\n\n[`7 guides total`]: /test\n",
      "[see       ][                ]\n\n[                ]: /test\n",
    ],
    [
      "[see `]`][`7 guides total`]\n\n[`7 guides total`]: /test\n",
      "[see    ][                ]\n\n[                ]: /test\n",
    ],
    [
      `[${longText}][\`7 guides total\`]\n\n[\`7 guides total\`]: /test\n`,
      `[${longText}][                ]\n\n[                ]: /test\n`,
    ],
    [
      "[foo] bar][`7 guides total`]\n\n[`7 guides total`]: /test\n",
      "[foo] bar][                ]\n\n[                ]: /test\n",
    ],
  ]);
});

test("blankCode masks definitions after list items, Setext headings, blockquotes, HTML blocks, and indented code", () => {
  expectBlanked([
    [
      "- first\n- [`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "- first\n- [                ]: /u\n\n[                ]\n",
    ],
    [
      "- first\n- [`7 guides total`]: /u\n",
      "- first\n- [                ]: /u\n",
    ],
    [
      "Title\n=====\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "Title\n=====\n[                ]: /u\n\n[                ]\n",
    ],
    [
      "Title\n--\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "Title\n--\n[                ]: /u\n\n[                ]\n",
    ],
    [
      "para\n> [`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "para\n> [                ]: /u\n\n[                ]\n",
    ],
    [
      "<!-- note -->\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "<!-- note -->\n[                ]: /u\n\n[                ]\n",
    ],
    [
      "<pre>\nhi\n</pre>\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "<pre>\nhi\n</pre>\n[                ]: /u\n\n[                ]\n",
    ],
    [
      "    code\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "        \n[                ]: /u\n\n[                ]\n",
    ],
    ["> ```\n> a\n```\nb\n```\n", ">    \n>  \n   \n \n   \n"],
    [
      "> > [`7 guides`\n> > total]: /test\n> >\n> > [`7 guides` total]\n",
      "> > [          \n> > total]: /test\n> >\n> > [           total]\n",
    ],
  ]);
});

test("blankCode closes list-contained fences and HTML blocks on unindented lines", () => {
  // List markers (`- `) stay intact on code lines to match CommonMark container
  // token boundaries and prevent cross-block regex bridging in callers.
  expectBlanked([
    [
      "- ```\n  x\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "-    \n   \n[                ]: /u\n\n[                ]\n",
    ],
    [
      "- item\n\n  ```\n  x\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "- item\n\n     \n   \n[                ]: /u\n\n[                ]\n",
    ],
    [
      "> - ```\n>   x\n> [`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "> -    \n>    \n> [                ]: /u\n\n[                ]\n",
    ],
    [
      "- <!--\n  x\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "- <!--\n  x\n[                ]: /u\n\n[                ]\n",
    ],
    ["- ```\n  a\n```\nb\n```\n", "-    \n   \n   \n \n   \n"],
    [
      "  ```\n  x\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "     \n   \n                      \n\n                  \n",
    ],
  ]);
});

test("blankCode handles mixed list/blockquote fences and nested-list dedents", () => {
  // Enclosing list markers (`- `, `- - `) stay intact on code lines so
  // container boundaries remain visible to downstream prose scanners.
  expectBlanked([
    ["- > ```\n  > x\n  > ```\n", "- >    \n  >  \n  >    \n"],
    ["> - ```\n>   x\n>   ```\n", "> -    \n>    \n>      \n"],
    ["> - > ```\n>   > x\n>   > ```\n", "> - >    \n>   >  \n>   >    \n"],
    ["- > - ```\n  >   x\n  >   ```\n", "- > -    \n  >    \n  >      \n"],
    [
      "- - ```\n    x\n  [`7 guides total`]: /u\n\n  [`7 guides total`]\n",
      "- -    \n     \n  [                ]: /u\n\n  [                ]\n",
    ],
    [
      "- - ```\n    x\n  ```\n  y\n  ```\n",
      "- -    \n     \n     \n   \n     \n",
    ],
    [
      "- item\n\n  ```\n  a\n```\nb\n```\n",
      "- item\n\n     \n   \n   \n \n   \n",
    ],
  ]);
});

test("blankCode handles zero-padded ordered list interruptions and indented code resembling containers", () => {
  expectBlanked([
    [
      "para\n01) [`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "para\n01) [                ]: /u\n\n[                ]\n",
    ],
    [
      "para\n01. [`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "para\n01. [                ]: /u\n\n[                ]\n",
    ],
    [
      "para\n01) [`7 guides total`]: /u\n",
      "para\n01) [                ]: /u\n",
    ],
    [
      "    > quote\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "           \n[                ]: /u\n\n[                ]\n",
    ],
    [
      "    - item\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "          \n[                ]: /u\n\n[                ]\n",
    ],
    [
      "\t> quote\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "        \n[                ]: /u\n\n[                ]\n",
    ],
  ]);
});

test("blankCode applies CommonMark tab stops, container bounds, and quote-depth blanking", () => {
  expectBlanked([
    ["> \t```\n> \tx\n> \t```\n", ">     \n>   \n>     \n"],
    [
      "   > \t[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "   > \t[                ]: /u\n\n[                ]\n",
    ],
    [
      "+ \t[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "+ \t[                ]: /u\n\n[                ]\n",
    ],
    [
      "* -\t[`a`]: /u1\n    [`7 guides total`]: /u2\n\n[`7 guides total`]\n",
      "* -\t[   ]: /u1\n    [                ]: /u2\n\n[                ]\n",
    ],
    [
      "[`a`]: /u1\n    [`7 guides total`]: /u2\n\n[`7 guides total`]\n",
      "[   ]: /u1\n    [                ]: /u2\n\n[                ]\n",
    ],
    [
      "[`a`]: /u1\n    * `b` [click][`7 guides total`]\n[`7 guides total`]: /u2\n\n[`a`]\n",
      "[   ]: /u1\n    *     [click][                ]\n[                ]: /u2\n\n[   ]\n",
    ],
    ["```\n> inside fence\n```\n", "   \n              \n   \n"],
    ["> ```\n> > inside\n> ```\n", ">    \n>         \n>    \n"],
    [">     > inside\n", ">             \n"],
    [
      "> para\n2) [`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "> para\n2) [                ]: /u\n\n[                ]\n",
    ],
    [
      "> ~~~\n> \n* >\t[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      ">    \n> \n* >\t[                ]: /u\n\n[                ]\n",
    ],
    [
      "para\n-\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "para\n-\n[                ]: /u\n\n[                ]\n",
    ],
    [
      "2) 2) 1. a\n        - b\nc\n       > q\n    ````js\n    \n    `````\n",
      "2) 2) 1. a\n        - b\nc\n       > q\n          \n    \n         \n",
    ],
    // List marker `-\t` stays intact before the indented code block to preserve container boundaries.
    ["[`a`]: /u\n  \t```\n-\t    code\n", "[   ]: /u\n  \t```\n-\t        \n"],
  ]);
});

test("blankCode follows CommonMark 0.31.2 + GFM on HTML types 6–7, Setext fences, and md4c departures", () => {
  expectBlanked([
    // HTML type 6 blocks containing fence-shaped text followed by real fences.
    [
      "</div>\r````\r\r`````\rx | `a\\|b`\r",
      "</div>\r````\r\r     \r          \r",
    ],
    [
      "<div>\n````\n\n> ~~~~~\n> quoted `one\n",
      "<div>\n````\n\n>      \n>            \n",
    ],
    // Setext `-` before a fence does not push a phantom list indent.
    ["para\n-\n  ```\n```\n", "para\n-\n     \n   \n"],
    // Type-7 `</span>` right after `[a]: /u` does not open an HTML block (CommonMark §4.6–4.7),
    // so the fence on the next line is real code; after a blank line `</span>` opens HTML type 7.
    [
      "[a]: /u\n</span>\n```\n7 guides total\n```\n",
      "[a]: /u\n</span>\n   \n              \n   \n",
    ],
    [
      "[a]: /u\n\n</span>\n```\n7 guides total\n```\n",
      "[a]: /u\n\n</span>\n```\n7 guides total\n```\n",
    ],
    // CommonMark 0.31.2 vs md4c: `</script>` is a type-7 closing tag (`script` is not a type-6 name)
    // that cannot interrupt an ordinary paragraph, but at this block-quote container boundary it closes
    // the block quote and opens a type-7 HTML block so `> ~~~~~` stays raw HTML (md4c treats it lazily).
    ["> two`\r</script>\r> ~~~~~\r", "> two`\r</script>\r> ~~~~~\r"],
    ["two`\r</script>\r> ~~~~~\r", "two`\r</script>\r>      \r"],
    [
      "</script>\n```\n7 guides total\n```\n",
      "</script>\n```\n7 guides total\n```\n",
    ],
    [
      "</script>\n\n```\n7 guides total\n```\n",
      "</script>\n\n   \n              \n   \n",
    ],
    // GFM tables: excess body cells still contain code spans (md4c drops them).
    [
      "| a | b |\n| - | - |\n| 1 | 2 | `tiers` |\n",
      "| a | b |\n| - | - |\n| 1 | 2 |         |\n",
    ],
    // Multiline quoted code span keeps enclosing `>` on continuation lines.
    ["> a `7 guides\n> total` ok\n", "> a          \n>        ok\n"],
    // Trailing blank lines of indented code stay intact (incl. tabs and >4-column whitespace-only lines),
    // while interior whitespace-only indented lines between code lines are blanked.
    ["    a\n\t\n\nprose\n", "     \n\t\n\nprose\n"],
    ["    a\n    \t\n\nprose\n", "     \n    \t\n\nprose\n"],
    ["    a\n    \t\n    b\n", "     \n     \n     \n"],
  ]);
});

function median(samples: number[]): number {
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)] as number;
}

function cpuMs(fn: () => void): number {
  const start = process.cpuUsage();
  fn();
  const delta = process.cpuUsage(start);
  return (delta.user + delta.system) / 1000;
}

function scalingRatio(
  smallFn: () => void,
  largeFn: () => void,
  floor: number,
  rounds = 5,
  work = cpuMs,
): number {
  // Warm up both sizes so JIT compilation does not skew the first round, then
  // interleave clean-heap CPU measurements and take the median ratio across
  // rounds so sibling runner load or carried-over GC does not skew one side
  // while a regression affecting most runs still fails.
  smallFn();
  largeFn();
  const ratios: number[] = [];
  for (let i = 0; i < rounds; i++) {
    Bun.gc(true);
    const small = work(smallFn);
    Bun.gc(true);
    const large = work(largeFn);
    ratios.push(large / Math.max(small, floor));
  }
  return median(ratios);
}

// Fixed text work that shares no code with blankCode. Like the parser behind it,
// it runs regular expressions over the whole text, keeps one record per token
// and builds a new string, so throttling, garbage collection and a cold JIT
// slow both down together. A bare loop allocates nothing and would stay fast
// while the mask waits for the garbage collector.
function blankWords(text: string): string {
  const tokens: { word: boolean; start: number; text: string }[] = [];
  for (const match of text.matchAll(/(\w+)|\s|[^\w\s]/g))
    tokens.push({
      word: match[1] !== undefined,
      start: match.index,
      text: match[0],
    });
  return tokens
    .map((token) => (token.word ? token.text.replace(/\w/g, " ") : token.text))
    .join("");
}

test("blankCode scales near-linearly on long tilde fence lines with U+2028", () => {
  const fenceDoc = (n: number): string =>
    `${"~".repeat(n)}${"a".repeat(n)}\u2028z\nx\n`;
  const smallDoc = fenceDoc(1024);
  const largeDoc = fenceDoc(8192);
  const ratio = scalingRatio(
    () => {
      for (let i = 0; i < 4; i++) blankCode(smallDoc);
    },
    () => {
      for (let i = 0; i < 4; i++) blankCode(largeDoc);
    },
    0.05,
  );
  expect(ratio).toBeLessThan(24);
});

test("blankCode scales near-linearly with many code-bearing definitions and inline code paragraphs", () => {
  const defDoc = (n: number): string => {
    const defs = Array.from({ length: n }, (_, i) => `[def \`c${i}\`]: /u${i}`);
    const paras = Array.from({ length: n }, (_, i) => `p ${i} \`s${i}\``);
    return `${defs.join("\n")}\n\n${paras.join("\n\n")}\n`;
  };
  const smallDoc = defDoc(2000);
  const largeDoc = defDoc(8000);
  const ratio = scalingRatio(
    () => {
      blankCode(smallDoc);
    },
    () => {
      blankCode(largeDoc);
    },
    0.1,
  );
  expect(ratio).toBeLessThan(7);
}, 30_000);

test("blankCode masks 64 KiB mixed Markdown near-linearly and within a fixed multiple of plain text work", () => {
  const chunk = [
    "## Section overview",
    "",
    "This paragraph explains how the repository checks prose counts such as `7 guides total`",
    "alongside [registered references][`fact-key`], ~~superseded wording~~, and ordinary prose.",
    "Keeping code blocks and inline code masked ensures prose checkers only inspect documentation",
    "statements that readers see outside fenced examples, tables, and link reference definitions.",
    "",
    "| Column | Description | Example |",
    "| --- | --- | --- |",
    "| `guides` | Tracked markdown guides in documentation | `7 guides total` |",
    "| `tools` | Maintained scripts under the tools directory | `9 tools listed` |",
    "",
    "```ts",
    "export function checkDocument(input: string): string {",
    "  const masked = input.trim();",
    '  return masked.length > 0 ? masked : "";',
    "}",
    "```",
    "",
    "Additional explanation paragraph with plain prose, an inline HTML comment <!-- measured -->,",
    "and an inline span `count >= 2` to verify that surrounding text stays aligned line for line.",
    "",
    "- First item mentioning `inline code` and a short explanation of the rule.",
    "- Second item with plain prose explaining why container markers remain intact.",
    "",
    "> A short blockquote noting that `9 tools listed` inside code stays masked while prose stays.",
    "",
    "[`fact-key`]: https://example.com/facts",
    "",
  ].join("\n");
  const mixedDoc = (size: number): string =>
    chunk.repeat(Math.ceil(size / chunk.length)).slice(0, size);
  const doc16k = mixedDoc(16_384);
  const doc64k = mixedDoc(65_536);
  const out = blankCode(doc64k);
  expect(out).toHaveLength(doc64k.length);
  expect(out).not.toContain("7 guides total");
  expect(out).toContain("<!-- measured -->");
  // The process's CPU time also counts the threads that compile and collect
  // garbage, which adds up to as much again to some samples. The mask runs on
  // this thread, so only this thread's work is compared.
  using clock = openThreadClock();
  const threadWork = (fn: () => void): number => {
    const start = clock.read();
    fn();
    return clock.read() - start;
  };
  const maskLarge = (): void => {
    blankCode(doc64k);
  };
  // Four calls on 16 KiB mask as much text as one on 64 KiB, so both samples take
  // about equally long. The limit allows sevenfold work for four times the text.
  const growth = scalingRatio(
    () => {
      for (let i = 0; i < 4; i++) blankCode(doc16k);
    },
    maskLarge,
    1,
    5,
    threadWork,
  );
  expect(growth).toBeLessThan(7 / 4);
  // Growth cannot show a slowdown that is the same at every size, so the mask is
  // also held to a multiple of fixed work on the same text in the same run.
  expect(blankWords(doc64k)).toHaveLength(doc64k.length);
  const cost = scalingRatio(
    () => {
      for (let i = 0; i < 4; i++) blankWords(doc64k);
    },
    maskLarge,
    1,
    3,
    threadWork,
  );
  expect(cost).toBeLessThan(8);
}, 30_000);

// Kept differential test: fixed Mulberry32 seed `20261226`, 2,000 generated
// documents across all 3 families, cross-checked against Bun.markdown (md4c).
test("blankCode matches Bun.markdown on 2,000 seeded 3-family documents wherever Bun and CommonMark agree", () => {
  const docs = generateDifferentialDocs(20261226);
  expect(docs).toHaveLength(2000);
  const failures: string[] = [];
  let agreedTokens = 0;
  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i] as string;
    const { agreed, faults } = diffFaults(doc, blankCode(doc));
    agreedTokens += agreed;
    if (faults.length > 0)
      failures.push(`doc ${i}: ${faults.slice(0, 3).join(", ")}`);
  }
  expect(agreedTokens).toBeGreaterThan(2000);
  expect(failures).toEqual([]);
}, 10_000);

test("blankCode handles long whitespace-only indented runs without call-stack spread overflow", () => {
  const blanks = "    \n".repeat(70_000);
  const doc = `    a\n${blanks}    b\n`;
  const out = blankCode(doc);
  expect(out).toHaveLength(doc.length);
  expect(out.startsWith("     \n")).toBe(true);
  expect(out.endsWith("     \n")).toBe(true);
  expect(out).not.toContain("a");
  expect(out).not.toContain("b");
});

test("blankCode masks container-dense nested and empty fences while keeping container markers", () => {
  const unit =
    "> - ````md\n>   ```\n>   7 guides total\n>   ```\n>   ````\n> - ```\n>   ```\n\n";
  const expectedUnit =
    "> -       \n>      \n>                 \n>      \n>       \n> -    \n>      \n\n";
  const doc = unit.repeat(60);
  expect(blankCode(doc)).toBe(expectedUnit.repeat(60));
});

test("differential helper preserves exact CRLF boundaries and catches partial code or HTML blanking", () => {
  const docs = generateDifferentialDocs(20261226);
  expect(docs.some((d) => d.includes("\r\r\n"))).toBe(false);

  const codeDoc = "prose `k1x2z` tail\n";
  const partialCode = "prose ` 1x2z` tail\n";
  expect(diffFaults(codeDoc, partialCode).faults.length).toBeGreaterThan(0);

  const unblankedDelim = "prose `     ` tail\n";
  expect(diffFaults(codeDoc, unblankedDelim).faults.length).toBeGreaterThan(0);

  const htmlDoc = "<!-- k3x4z -->\nprose\n";
  const blankedHtml = "              \nprose\n";
  expect(diffFaults(htmlDoc, blankedHtml).faults.length).toBeGreaterThan(0);
});
