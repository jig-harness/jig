// Scope: Markdown and code as the page shows them, and what a text written by
// an agent can never do to the page.
import { expect, test } from "bun:test";
import { highlighted } from "../highlight.ts";
import { prose, proseLine } from "../prose.ts";
import { useDocument } from "./dom.ts";

useDocument();

const html = (text: string) => prose(text).innerHTML;

const line = (text: string, links = true) => {
  const node = document.createElement("p");
  node.append(...proseLine(text, { links }));
  return node.innerHTML;
};

test("each block of a text becomes its own element", () => {
  const root = prose(
    [
      "# Plan",
      "",
      "Use **one** queue, *not* ~~two~~.",
      "Then `retry`.",
      "",
      "> Asked before",
      "",
      "3. Third",
      "4. Fourth",
      "   - nested",
      "",
      "- [x] done",
      "- [ ] open",
      "",
      "| Host | Free |",
      "| --- | --- |",
      "| Cedar | 2 |",
      "",
      "---",
    ].join("\n"),
  );
  expect([...root.children].map(({ tagName }) => tagName)).toEqual([
    "H3",
    "P",
    "BLOCKQUOTE",
    "OL",
    "UL",
    "DIV",
    "HR",
  ]);
  expect(root.querySelector("p")?.innerHTML).toBe(
    "Use <strong>one</strong> queue, <em>not</em> <del>two</del>.\nThen <code>retry</code>.",
  );
  expect(root.querySelector("ol")?.getAttribute("start")).toBe("3");
  expect(root.querySelector("ol ul")?.textContent).toBe("nested");
  expect(
    [...root.querySelectorAll(".prose-task")].map((item) => item.textContent),
  ).toEqual(["☑ done", "☐ open"]);
  expect(
    [...root.querySelectorAll("th, td")].map((cell) => cell.textContent),
  ).toEqual(["Host", "Free", "Cedar", "2"]);
});

test("a text cannot run, load or hide anything through HTML", () => {
  for (const text of [
    '<img src="https://example.com/a.png" onerror="alert(1)">',
    "<script>alert(1)</script>",
    "<!-- hidden -->",
    'Fine <a href="javascript:alert(1)">here</a>',
  ]) {
    const root = prose(text);
    expect(root.textContent).toBe(text);
    expect(root.querySelector("img, script")).toBeNull();
    for (const { href } of root.querySelectorAll("a"))
      expect(href).toBe("https://example.com/a.png");
  }
});

test("a link opens only an HTTP(S) page and visibly names its destination", () => {
  const root = prose(
    "[the run](https://example.com/run) and https://example.com/log.",
  );
  expect(
    [...root.querySelectorAll("a")].map(({ textContent, title, rel }) => [
      textContent,
      title,
      rel,
    ]),
  ).toEqual([
    [
      "the run (https://example.com/run)",
      "https://example.com/run",
      "noopener noreferrer",
    ],
    [
      "https://example.com/log",
      "https://example.com/log",
      "noopener noreferrer",
    ],
  ]);
  for (const address of [
    "javascript:alert(1)",
    "data:text/html,x",
    "tel:123",
    "mailto:review@example.com",
    "#work",
    "/github/app",
  ])
    expect(html(`[here](${address})`)).not.toContain("<a");
});

test("a picture is a link to it, so that the page loads none", () => {
  const root = prose("![Before](https://example.com/a.png)");
  expect(root.querySelector("img")).toBeNull();
  expect(root.querySelector("a")?.textContent).toBe(
    "Image: Before (https://example.com/a.png)",
  );
  expect(root.querySelector("a")?.href).toBe("https://example.com/a.png");
});

test("text within a line has marks but no block, and no link within a link", () => {
  expect(line("Keep `a.ts` **and** b?")).toBe(
    "Keep <code>a.ts</code> <strong>and</strong> b?",
  );
  for (const block of ["1. Which one?", "# Which one?", "One.\n\nTwo?"])
    expect(line(block)).toBe(block);
  expect(line("See [it](https://example.com/)?")).toContain("<a");
  expect(line("See [it](https://example.com/)?", false)).toBe("See it?");
});

test("code has the colours of its language and keeps every character", () => {
  const root = prose('```ts\nconst a = "<b>"; // why\n```');
  const code = root.querySelector("pre code");
  expect(code?.textContent).toBe('const a = "<b>"; // why');
  expect(code?.querySelector(".th-keyword")?.textContent).toBe("const");
  expect(code?.querySelector(".th-string")?.textContent).toBe('"<b>"');
  expect(code?.querySelector(".th-comment")?.textContent).toBe("// why");
  // A language nobody knows, or none, stays plain.
  expect(highlighted("const a = 1", "nonesuch")).toEqual(["const a = 1"]);
  expect(highlighted("const a = 1")).toEqual(["const a = 1"]);
});

test("decision text shows invisible characters, in prose and inline code", () => {
  expect(prose("left\u202eright and `a\u200bb`").textContent).toBe(
    "left‹U+202E›right and a‹U+200B›b",
  );
  const emoji = "⚠\ufe0f 👩\u200d💻 1\ufe0f\u20e3";
  expect(prose(emoji).textContent).toBe(emoji);
});

test("oversized Markdown has a bounded plain-text preview", () => {
  const root = prose("**text** ".repeat(100_000));
  expect(root.querySelector("strong")).toBeNull();
  expect(root.textContent?.length).toBeLessThan(9_000);
  expect(root.textContent).toContain("Text truncated");
});
