import { expect, test } from "bun:test";
import { blankCode } from "./files.ts";

test("blankCode ends a GFM table when a list starts right after it", () => {
  const input = "| a |\n| --- |\n| b |\n- `7 guides\n  total`\n";
  const blanked = blankCode(input);
  expect(blanked.split("\n")).toHaveLength(input.split("\n").length);
  expect(blanked).not.toContain("7 guides");
  expect(blanked).not.toContain("total");
});

test("blankCode rejects a GFM table when header and delimiter cell counts differ", () => {
  const oneOverTwo = "a `b\n| 7 guides total ` |\n| --- | --- |\n";
  expect(blankCode(oneOverTwo)).not.toContain("7 guides total");

  const twoOverOne = "a `b\n| 7 guides total ` | c |\n| --- |\n";
  expect(blankCode(twoOverOne)).not.toContain("7 guides total");
});

test("blankCode parses a list item's own leaf blocks", () => {
  // Heading on first line followed by an indented paragraph: two separate blocks.
  const headingThenPara = "- # `Heading\n  7 guides total `\n";
  expect(blankCode(headingThenPara)).toContain("7 guides total");

  // Indented `2.` cannot interrupt a paragraph in CommonMark, so the span stays open.
  const indentedTwo = "- a `b\n  2. 7 guides total `\n";
  expect(blankCode(indentedTwo)).not.toContain("7 guides total");
});

test("blankCode blanks fenced blocks in containers, indented code, and tricky spans", () => {
  const cases: [string, string, boolean][] = [
    [
      "> ```\n> 7 guides total\n> ```\n> 8 guides total\n",
      "7 guides total",
      false,
    ],
    [
      "> ```\n> 7 guides total\n> ```\n> 8 guides total\n",
      "8 guides total",
      true,
    ],
    [
      "- item\n\n  ```ts 7 guides total\n  9 guides total\n  ```\n",
      "7 guides total",
      false,
    ],
    [
      "- item\n\n  ```ts 7 guides total\n  9 guides total\n  ```\n",
      "9 guides total",
      false,
    ],
    ["    7 guides total\n\n8 guides total\n", "7 guides total", false],
    ["    7 guides total\n\n8 guides total\n", "8 guides total", true],
    ["\\``7 guides total`\n", "7 guides total", false],
    ["\\\\``7 guides total``\n", "7 guides total", false],
    ["`7 guides total\\`\n", "7 guides total", false],
    ["`` `7 guides total` ``\n", "7 guides total", false],
    ["| `7 \\| guides total` |\n| --- |\n", "7", false],
    ["_`7 guides total`_x\n", "7 guides total", false],
    ["foo\n    ```\n    7 guides total ```\n", "7 guides total", false],
  ];
  for (const [input, needle, shouldKeep] of cases) {
    const out = blankCode(input);
    expect(out.split("\n")).toHaveLength(input.split("\n").length);
    if (shouldKeep) expect(out).toContain(needle);
    else expect(out).not.toContain(needle);
  }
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
