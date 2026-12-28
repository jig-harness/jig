import { describe, expect, it } from "bun:test";
import { reviewerStickyBody } from "../../../packages/harness/src/skills/drive-pr/lib/status/reviewer-sticky.ts";
import { parseDeclaredUnanchored } from "../../../plugin/shared/review-summary/unanchored.ts";

const MARKER = "<!-- sticky -->";
const comment = (body: string) => ({
  body,
  user: { login: "reviewer[bot]" },
});

const LIVE_DECLARATION =
  "_2 finding(s) without a diff-anchorable line are in the summary above only._";

describe("sticky structure", () => {
  it("reads the declared count as Jig's reviewer writes it", () => {
    expect(parseDeclaredUnanchored(LIVE_DECLARATION)).toBe(2);
    expect(
      parseDeclaredUnanchored(
        `> 2 findings without a diff-anchorable line\n\n${LIVE_DECLARATION}\n`,
      ),
    ).toBe(2);
    expect(() =>
      parseDeclaredUnanchored(
        `> 1 finding without a diff-anchorable line\n\n${LIVE_DECLARATION}\n`,
      ),
    ).toThrow("conflict");
  });

  it.each(["-1", "−1", "1.5", "2x"])(
    "refuses the count %s in the reviewer's words",
    (count) => {
      expect(() =>
        parseDeclaredUnanchored(LIVE_DECLARATION.replace("2", count)),
      ).toThrow("invalid");
    },
  );

  it.each([
    ["in a sentence", `The reviewer writes ${LIVE_DECLARATION}`],
    ["in a code span", `\`${LIVE_DECLARATION}\``],
    ["in a fence", `\`\`\`md\n${LIVE_DECLARATION}\n\`\`\``],
    [
      "in emphasized prose",
      "_Some findings without a diff-anchorable line are fine._",
    ],
  ])("does not read the reviewer's words %s as a count", (_, body) => {
    expect(parseDeclaredUnanchored(body)).toBe(0);
  });

  it("masks a code span block split by a whitespace-only line", () => {
    const body =
      "`open\n \t\n> 2 findings without a diff-anchorable line\n \t\nclose`\n";
    expect(parseDeclaredUnanchored(body)).toBe(2);
  });

  it("does not read a fence opened on a list item as evidence", () => {
    const body = `${MARKER}\n- \`\`\`\n  example\n  \`\`\`\nreal\n`;
    const kept = reviewerStickyBody(comment(body), () => true, MARKER);
    expect(kept).toContain("real");
    expect(kept).not.toContain("example");
  });

  it("keeps evidence after a list-item fence closes with indentation", () => {
    const body = `${MARKER}\n1. \`\`\`\n   <!-- fake -->\n   \`\`\`\n<!-- real -->\n`;
    const kept = reviewerStickyBody(comment(body), () => true, MARKER);
    expect(kept).toContain("<!-- real -->");
    expect(kept).not.toContain("fake");
  });

  it("reads a backtick run after a non-1 ordered marker in a paragraph as a code span", () => {
    const body = `${MARKER}\ntext\n2. \`\`\`\n<!-- fake -->\nend \`\`\`\n`;
    const kept = reviewerStickyBody(comment(body), () => true, MARKER);
    expect(kept).toContain("2. ```");
    expect(kept).not.toContain("<!-- fake");
  });
});
