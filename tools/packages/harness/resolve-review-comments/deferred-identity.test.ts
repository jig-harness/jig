/**
 * deferred-identity.test.ts — the deferred finding identity grammar in
 * lib/deferred-identity.ts: the summary key, the heading key read back after
 * a tracker rewrites links, and the Markdown-aware lines a description holds.
 */

import { describe, expect, it } from "bun:test";
import {
  authoritativeLines,
  entryHeadings,
  hasEntry,
  headingEntryKey,
  summaryEntryKey,
} from "../../../../packages/harness/src/skills/resolve-review-comments/lib/deferred-identity.ts";

const url = "https://github.com/example/project/pull/123#discussion_r9";

describe("summary finding identity", () => {
  const commentUrl =
    "https://github.com/example/project/pull/123#issuecomment-5649338286";

  it("keys two findings from one sticky comment independently", () => {
    const first = summaryEntryKey(commentUrl, "3b78f436d805f279");
    const second = summaryEntryKey(commentUrl, "1fdc34934304d731");
    expect(first).not.toBe(second);
  });
});

describe("hasEntry / headingEntryKey / entryHeadings", () => {
  it("hasEntry is the same predicate the append keys on", () => {
    expect(hasEntry(`## Entries\n\n### ${url}`, url)).toBe(true);
    expect(hasEntry("## Entries", url)).toBe(false);
  });

  it("survives a tracker rewriting the bare URL into a markdown link", () => {
    // Measured on a real batch: Linear stores `### <url>` back as
    // `### [<url>](<<url>>)`. An exact line-equality key never matches after
    // that round trip.
    const linkified = `### [${url}](<${url}>)`;
    expect(headingEntryKey(linkified)).toBe(url);
    expect(hasEntry(linkified, url)).toBe(true);
    // The plain markdown-link form too, in case the wrapping ever changes.
    expect(headingEntryKey(`### [${url}](${url})`)).toBe(url);
  });

  it("still refuses a prefix match through the link form", () => {
    // `..._r1` inside `..._r10` is still not a match.
    const short = "https://github.com/example/project/pull/123#discussion_r1";
    expect(hasEntry(`### [${short}0](<${short}0>)`, short)).toBe(false);
  });

  it("rejects an INDENTED code-block heading, accepts a legal 1-3 space one", () => {
    // 4+ spaces is an indented code block in CommonMark, so a Markdown example
    // inside a description must not read as a real entry. 0-3 spaces still
    // parses as a heading and must keep working.
    expect(headingEntryKey(`    ### ${url}`)).toBe(null);
    expect(headingEntryKey(`\t### ${url}`)).toBe(null);
    expect(hasEntry(`    ### ${url}`, url)).toBe(false);
    expect(headingEntryKey(`   ### ${url}`)).toBe(url);
    expect(hasEntry(`   ### ${url}`, url)).toBe(true);
  });

  it("does NOT count a heading inside a FENCED code block", () => {
    const fenced = ["## Entries", "", "```", `### ${url}`, "```"].join("\n");
    expect(entryHeadings(fenced)).toEqual([]);
    expect(hasEntry(fenced, url)).toBe(false);

    // tildes too, and a fence carrying an info string
    const tilde = ["~~~markdown", `### ${url}`, "~~~"].join("\n");
    expect(hasEntry(tilde, url)).toBe(false);
    const info = ["```md", `### ${url}`, "```"].join("\n");
    expect(hasEntry(info, url)).toBe(false);
  });

  it("a SHORTER pseudo-closer does not end a longer fence", () => {
    // CommonMark: a closer must be at least as long as its opener.
    const doc = ["````", "```", `### ${url}`, "````"].join("\n");
    expect(entryHeadings(doc)).toEqual([]);
    expect(hasEntry(doc, url)).toBe(false);
  });

  it("a backtick opener carrying a backtick in its info string is not a fence", () => {
    const doc = ["``` js `x`", `### ${url}`].join("\n");
    expect(entryHeadings(doc)).toEqual([url]);
    expect(hasEntry(doc, url)).toBe(true);
  });

  it("a closer carrying an info string does not close the fence", () => {
    const doc = ["```", "``` still-code", `### ${url}`, "```"].join("\n");
    expect(hasEntry(doc, url)).toBe(false);
  });

  it("a tilde fence is closed by tildes, not by backticks", () => {
    const doc = ["~~~", "```", `### ${url}`, "~~~"].join("\n");
    expect(hasEntry(doc, url)).toBe(false);
  });

  it("still sees a real heading after a fenced block closes", () => {
    const doc = ["```", "code", "```", "", `### ${url}`].join("\n");
    expect(entryHeadings(doc)).toEqual([url]);
    expect(hasEntry(doc, url)).toBe(true);
  });

  it("does NOT count a heading or identity inside an HTML comment", () => {
    const identity = "Deferred finding: https://example.test/source";
    const doc = [
      "<!-- Markdown example",
      `### ${url}`,
      identity,
      "-->",
      "real content",
    ].join("\n");
    expect(entryHeadings(doc)).toEqual([]);
    expect(authoritativeLines(doc)).toEqual(["real content"]);
  });

  it("does not let a fence inside an HTML comment hide later entries", () => {
    const identity = "Deferred finding: https://example.test/source";
    const doc = ["<!--", "```", "-->", `### ${url}`, identity].join("\n");
    expect(entryHeadings(doc)).toEqual([url]);
    expect(authoritativeLines(doc)).toEqual([`### ${url}`, identity]);
  });

  it("does not treat Markdown examples as HTML comments", () => {
    const identity = "Deferred finding: https://example.test/source";
    const doc = ["`<!--`", "    <!--", `### ${url}`, identity].join("\n");
    expect(entryHeadings(doc)).toEqual([url]);
    expect(authoritativeLines(doc)).toEqual(["`<!--`", `### ${url}`, identity]);
  });

  it("requires complete equal-length backtick runs before seeing a comment", () => {
    const identity = "Deferred finding: https://example.test/source";
    const doc = ["Example: ``x```<!--`", identity, "-->", `### ${url}`].join(
      "\n",
    );
    expect(entryHeadings(doc)).toEqual([url]);
    expect(authoritativeLines(doc)).toEqual([
      "Example: ``x```<!--`",
      `### ${url}`,
    ]);
  });

  it("carries an inline code span across lines in one paragraph", () => {
    const identity = "Deferred finding: https://example.test/source";
    const doc = ["Example: `<!--", "literal`", "", identity, `### ${url}`].join(
      "\n",
    );
    expect(entryHeadings(doc)).toEqual([url]);
    expect(authoritativeLines(doc)).toEqual([
      "Example: `<!--",
      identity,
      `### ${url}`,
    ]);
  });

  it("does not carry inline code across a heading boundary", () => {
    const identity = "Deferred finding: https://example.test/source";
    const doc = ["### Note `", `### ${url}`, identity, "`"].join("\n");
    expect(entryHeadings(doc)).toEqual(["Note `", url]);
    expect(authoritativeLines(doc)).toEqual([
      "### Note `",
      `### ${url}`,
      identity,
      "`",
    ]);
  });

  it("does not carry inline code from a heading or through a fenced block", () => {
    const identity = "Deferred finding: https://example.test/source";
    const heading = ["### Note `", identity, "`"].join("\n");
    const fenced = ["Example: `", "~~~", "`", "~~~", "", identity].join("\n");

    expect(authoritativeLines(heading)).toEqual(["### Note `", identity, "`"]);
    expect(authoritativeLines(fenced)).toEqual(["Example: `", identity]);
  });

  it("does not carry inline code through a thematic break", () => {
    const identity = "Deferred finding: https://example.test/source";
    const doc = ["Example: `", "***", "<!--`", identity, "-->"].join("\n");

    expect(entryHeadings(doc)).toEqual([]);
    expect(authoritativeLines(doc)).toEqual(["Example: `", "***"]);
  });

  it("does not carry inline code through HTML or setext-heading boundaries", () => {
    const identity = "Deferred finding: https://example.test/source";
    const html = ["Example: `", "<!--`", identity, "-->"].join("\n");
    const setext = ["Example: `", "===", "<!--`", identity, "-->"].join("\n");

    expect(entryHeadings(html)).toEqual([]);
    expect(authoritativeLines(html)).toEqual(["Example: `"]);
    expect(entryHeadings(setext)).toEqual([]);
    expect(authoritativeLines(setext)).toEqual(["Example: `", "==="]);
  });

  it("does not mistake an invalid backtick fence for an inline-code boundary", () => {
    const identity = "Deferred finding: https://example.test/source";
    const doc = ["Example: `<!--", "```not`a-fence", "", identity].join("\n");

    expect(authoritativeLines(doc)).toEqual(["Example: `<!--", identity]);
  });

  it("is not fooled by a non-heading line or a deeper heading", () => {
    expect(headingEntryKey(`> ### ${url}`)).toBe(null);
    expect(headingEntryKey(`text ${url}`)).toBe(null);
    expect(hasEntry(`#### ${url}`, url)).toBe(false);
  });
});
