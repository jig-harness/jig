import { expect, test } from "bun:test";
import { blankCode } from "./files.ts";
import { MARKDOWN_OPTIONS, RENDER_KINDS } from "./markdown-code.ts";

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

test("blankCode masks every code span of a 999-byte label that has no room for markers", () => {
  const head = "`a` `a` `a` `a` `7 guides total`";
  const label = `${head}${".".repeat(999 - head.length)}`;
  const blank = `${" ".repeat(head.length)}${".".repeat(999 - head.length)}`;
  expectBlanked([
    [`[${label}]\n\n[${label}]: /test\n`, `[${blank}]\n\n[${blank}]: /test\n`],
    [
      `[${label}][]\n\n[${label}]: /test\n`,
      `[${blank}][]\n\n[${blank}]: /test\n`,
    ],
  ]);
});

test("blankCode does not take a raw HTML backtick pair for a label's unmarked code span", () => {
  const span = "`7 guides total`";
  const label = `${span}${".".repeat(999 - span.length)}`;
  const blank = `${" ".repeat(span.length)}${".".repeat(999 - span.length)}`;
  const html = `<div>\n${span}\n</div>\n\n`;
  expectBlanked([
    [
      `${html}[${label}]\n\n[${label}]: /test\n`,
      `${html}[${blank}]\n\n[${blank}]: /test\n`,
    ],
    [
      `${html}[${label}][]\n\n[${label}]: /test\n`,
      `${html}[${blank}][]\n\n[${blank}]: /test\n`,
    ],
  ]);
});

test("blankCode masks a span whose opener looks like a fence with a backtick in its info", () => {
  expectBlanked([
    ["    code\n```a `` b\n|  ``` c\n", "        \n         \n       c\n"],
    ["* ```a`b``` c\n\n~~~\nx\n~~~\n", "*           c\n\n   \n \n   \n"],
  ]);
});

test("blankCode keeps a fence-shaped prose line above an indented code block", () => {
  expectBlanked([
    ["- ```b`c\n>     code\n", "- ```b`c\n>         \n"],
    ["- > a\n      ``` b\n>     code\n", "- > a\n      ``` b\n>         \n"],
  ]);
});

// Random documents compared with Bun's own parse: every token Bun renders
// inside code must be blanked, every token it renders as prose must stay, and
// the code spans of a definition's label must be blanked once Bun consumed it.
const TOKEN = /\b[kK][a-zA-Z0-9]*[xX]\d+[zZ]\b/g;

function parsedTokens(markdown: string): {
  code: Set<string>;
  prose: Set<string>;
} {
  const code = new Set<string>();
  const prose = new Set<string>();
  const note = (into: Set<string>, text: string | undefined): string => {
    for (const token of text?.match(TOKEN) ?? []) into.add(token);
    return "";
  };
  const callbacks: Record<string, (children: string | undefined) => string> = {
    text: (children) => `${note(prose, children)}${children ?? ""}`,
    codespan: (children) => note(code, children),
    code: (children) => note(code, children),
  };
  for (const kind of RENDER_KINDS)
    if (kind !== "codespan" && kind !== "code")
      callbacks[kind] = (children) => children ?? "";
  Bun.markdown.render(
    markdown,
    callbacks as Parameters<typeof Bun.markdown.render>[1],
    MARKDOWN_OPTIONS,
  );
  return { code, prose };
}

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A document of code spans, reference links (some near 999 bytes), definitions and fences. */
function randomDocument(random: () => number): string {
  let count = 0;
  const token = (): string =>
    `k${(count++).toString(36)}x${Math.floor(random() * 9)}z`;
  const pick = <T>(items: T[]): T =>
    items[Math.floor(random() * items.length)] as T;
  const span = (): string =>
    pick([
      (t: string) => `\`${t}\``,
      (t: string) => `\`\` ${t} \`\``,
      (t: string) => `\`${t} total\``,
      (t: string) => `\`a${t}\``,
    ])(token());
  const label = (): string => {
    const parts = Array.from({ length: 1 + Math.floor(random() * 5) }, () =>
      random() < 0.7 ? span() : token(),
    );
    let text = parts.join(random() < 0.5 ? " " : "");
    if (random() < 0.4) {
      const fill = pick([".", "x", "é", "-", " ", "ab"]);
      const room = 999 - Math.floor(random() * 4);
      while (new TextEncoder().encode(text + fill).length <= room) text += fill;
    }
    return text;
  };
  const definitions: string[] = [];
  const inline = (): string =>
    Array.from({ length: 1 + Math.floor(random() * 4) }, () => {
      const choice = Math.floor(random() * 6);
      if (choice === 0) return token();
      if (choice === 1) return span();
      const text = label();
      // Bun matches labels case-insensitively; the definition's tokens are
      // upper case so the two copies stay apart in the output.
      if (random() < 0.85)
        definitions.push(
          `[${text.replace(TOKEN, (t) => t.toUpperCase())}]: /u${count}`,
        );
      return pick([`[${text}]`, `[${text}][]`, `[${token()}][${text}]`]);
    }).join(" ");
  const blocks = Array.from({ length: 1 + Math.floor(random() * 5) }, () =>
    pick([
      () => inline(),
      () => `> ${inline()}`,
      () => `- ${inline()}\n- ${inline()}`,
      () => `\`\`\`\n${token()} \`${token()}\`\n\`\`\``,
      () => `# ${inline()}`,
    ])(),
  );
  for (const definition of definitions)
    blocks.splice(Math.floor(random() * (blocks.length + 1)), 0, definition);
  return `${blocks.join("\n\n")}\n`;
}

function maskFaults(markdown: string): string[] {
  const { code, prose } = parsedTokens(markdown);
  const out = blankCode(markdown);
  const faults: string[] = [];
  if (out.split("\n").length !== markdown.split("\n").length)
    faults.push("line count changed");
  for (const t of code) if (out.includes(t)) faults.push(`code kept: ${t}`);
  for (const t of prose)
    if (!code.has(t) && !out.includes(t)) faults.push(`prose lost: ${t}`);
  for (const match of markdown.matchAll(/^\[(.*)\]: \/u\d+$/gm)) {
    const label = match[1] ?? "";
    if ((label.match(TOKEN) ?? []).some((t) => prose.has(t))) continue;
    for (const t of parsedTokens(label).code)
      if (out.includes(t)) faults.push(`definition code kept: ${t}`);
  }
  return faults;
}

test("blankCode masks exactly the code Bun parses in random documents", () => {
  const failures: string[] = [];
  for (let seed = 1; seed <= 200; seed++) {
    const markdown = randomDocument(seeded(seed));
    const faults = maskFaults(markdown);
    if (faults.length > 0)
      failures.push(`seed ${seed}: ${faults.slice(0, 3).join(", ")}`);
  }
  expect(failures).toEqual([]);
}, 60_000);

test("blankCode blanks all fenced blocks when an empty fenced block precedes many fenced blocks", () => {
  const blocks = Array.from(
    { length: 20 },
    (_, i) => `\`\`\`ts\n7 guides total ${i}\n\`\`\`\n`,
  ).join("\n");
  const input = `\`\`\`\n\`\`\`\n\n${blocks}`;
  const out = blankCode(input);
  expect(out.split("\n")).toHaveLength(input.split("\n").length);
  expect(out).not.toContain("7 guides total");
  expect(out).not.toContain("```");

  const emptyLast = `${blocks}\n\`\`\`\n\`\`\`\n`;
  const outLast = blankCode(emptyLast);
  expect(outLast.split("\n")).toHaveLength(emptyLast.split("\n").length);
  expect(outLast).not.toContain("7 guides total");
  expect(outLast).not.toContain("```");

  const manyEmpty = Array.from({ length: 25 }, () => "```\n```\n").join("\n");
  const outManyEmpty = blankCode(manyEmpty);
  expect(outManyEmpty.split("\n")).toHaveLength(manyEmpty.split("\n").length);
  expect(outManyEmpty).not.toContain("```");
});

test("blankCode masks full reference labels when link text holds brackets, code spans, or over 999 bytes", () => {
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
    // Unmatched `]` before a shortcut reference keeps resolving as a shortcut link.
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
  ]);
});

test("blankCode blanks a bare fenced block closing fence after a blockquote-ended fenced block", () => {
  expectBlanked([["> ```\n> a\n```\nb\n```\n", ">    \n>  \n   \n \n   \n"]]);
});

test("blankCode masks multiline reference labels inside nested blockquotes", () => {
  expectBlanked([
    [
      "> > [`7 guides`\n> > total]: /test\n> >\n> > [`7 guides` total]\n",
      "> > [          \n> > total]: /test\n> >\n> > [           total]\n",
    ],
  ]);
});

test("blankCode masks 999-byte shortcut and collapsed references when a definition or full reference comes first", () => {
  const head = "`a` `a` `a` `a` `7 guides total`";
  const label = `${head}${".".repeat(999 - head.length)}`;
  const blank = `${" ".repeat(head.length)}${".".repeat(999 - head.length)}`;
  expectBlanked([
    [`[${label}]: /test\n\n[${label}]\n`, `[${blank}]: /test\n\n[${blank}]\n`],
    [
      `[${label}]: /test\n\n[${label}][]\n`,
      `[${blank}]: /test\n\n[${blank}][]\n`,
    ],
    [
      `[click][${label}]\n\n[${label}]\n\n[${label}]: /test\n`,
      `[click][${blank}]\n\n[${blank}]\n\n[${blank}]: /test\n`,
    ],
  ]);
});

test("blankCode masks 999-byte definition and full-reference labels padded with punctuation", () => {
  const head = "`a` `b`";
  const label = `${head}${".".repeat(999 - head.length)}`;
  const blank = `${" ".repeat(head.length)}${".".repeat(999 - head.length)}`;
  expectBlanked([
    [
      `[click][${label}]\n\n[${label}]: /test\n`,
      `[click][${blank}]\n\n[${blank}]: /test\n`,
    ],
  ]);
});

test("blankCode closes list-contained fences and HTML blocks on unindented lines", () => {
  expectBlanked([
    [
      "- ```\n  x\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "     \n   \n[                ]: /u\n\n[                ]\n",
    ],
    [
      "- item\n\n  ```\n  x\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "- item\n\n     \n   \n[                ]: /u\n\n[                ]\n",
    ],
    [
      "> - ```\n>   x\n> [`7 guides total`]: /u\n\n[`7 guides total`]\n",
      ">      \n>    \n> [                ]: /u\n\n[                ]\n",
    ],
    [
      "- <!--\n  x\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "- <!--\n  x\n[                ]: /u\n\n[                ]\n",
    ],
    ["- ```\n  a\n```\nb\n```\n", "     \n   \n   \n \n   \n"],
    // Near-miss: a top-level 2-space indented fence is not in a list, so unindented lines stay inside it.
    [
      "  ```\n  x\n[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "     \n   \n                      \n\n                  \n",
    ],
  ]);
});

test("blankCode masks 999-byte hidden labels padded with spaces", () => {
  const head = "`a`";
  const label = `${head}${" ".repeat(999 - head.length)}`;
  const blank = `${" ".repeat(head.length)}${" ".repeat(999 - head.length)}`;
  expectBlanked([
    [`[${label}]: /test\n`, `[${blank}]: /test\n`],
    [
      `[click][${label}]\n\n[${label}]: /test\n`,
      `[click][${blank}]\n\n[${blank}]: /test\n`,
    ],
  ]);
});

test("blankCode handles mixed list/blockquote fences and nested-list dedents", () => {
  expectBlanked([
    ["- > ```\n  > x\n  > ```\n", "       \n  >  \n  >    \n"],
    ["> - ```\n>   x\n>   ```\n", ">      \n>    \n>      \n"],
    ["> - > ```\n>   > x\n>   > ```\n", ">        \n>   >  \n>   >    \n"],
    ["- > - ```\n  >   x\n  >   ```\n", "         \n  >    \n  >      \n"],
    [
      "- - ```\n    x\n  [`7 guides total`]: /u\n\n  [`7 guides total`]\n",
      "       \n     \n  [                ]: /u\n\n  [                ]\n",
    ],
    [
      "- - ```\n    x\n  ```\n  y\n  ```\n",
      "       \n     \n     \n   \n     \n",
    ],
    [
      "- item\n\n  ```\n  a\n```\nb\n```\n",
      "- item\n\n     \n   \n   \n \n   \n",
    ],
  ]);
});

function medianMs(fn: () => void, reps = 3): number {
  fn();
  const samples: number[] = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)] as number;
}

test("blankCode scales near-linearly on long tilde fence lines with U+2028", () => {
  const fenceDoc = (n: number): string =>
    `${"~".repeat(n)}${"a".repeat(n)}\u2028z\nx\n`;
  const small = medianMs(() => {
    for (let i = 0; i < 4; i++) blankCode(fenceDoc(1024));
  });
  const large = medianMs(() => {
    for (let i = 0; i < 4; i++) blankCode(fenceDoc(8192));
  });
  expect(large / Math.max(small, 0.05)).toBeLessThan(24);
});

test("blankCode scales near-linearly with many code-bearing definitions and inline code paragraphs", () => {
  const defDoc = (n: number): string => {
    const defs = Array.from({ length: n }, (_, i) => `[def \`c${i}\`]: /u${i}`);
    const paras = Array.from({ length: n }, (_, i) => `p ${i} \`s${i}\``);
    return `${defs.join("\n")}\n\n${paras.join("\n\n")}\n`;
  };
  const small = medianMs(() => blankCode(defDoc(1000)));
  const large = medianMs(() => blankCode(defDoc(4000)));
  expect(large / Math.max(small, 0.1)).toBeLessThan(7);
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
    // Blockquote optional space + tab advances only 2 columns (col 2 -> 4), not 4.
    ["> \t```\n> \tx\n> \t```\n", ">     \n>   \n>     \n"],
    [
      "   > \t[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "   > \t[                ]: /u\n\n[                ]\n",
    ],
    [
      "+ \t[`7 guides total`]: /u\n\n[`7 guides total`]\n",
      "+ \t[                ]: /u\n\n[                ]\n",
    ],
    // Relative indentation inside nested lists and indented definitions after a definition.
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
    // Literal `>` inside fenced and indented code blocks is blanked; enclosing `>` stays.
    ["```\n> inside fence\n```\n", "   \n              \n   \n"],
    ["> ```\n> > inside\n> ```\n", ">    \n>         \n>    \n"],
    [">     > inside\n", ">             \n"],
    // Blockquote exit into ordered list, new list before quote, Setext `-`, and lazy list fence.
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
    // Fence-shaped prose line above an indented code block stays intact.
    ["[`a`]: /u\n  \t```\n-\t    code\n", "[   ]: /u\n  \t```\n          \n"],
  ]);
});
