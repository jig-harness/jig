/** Direct unit tests for canonical Markdown normalisation edge cases. */

import { describe, expect, it } from "bun:test";
import {
  canonicalRenderBody,
  canonicalTableLine,
  isTableLine,
} from "../../../../packages/harness/src/skills/plan-epic/lib/canonical-markdown.ts";

describe("canonicalTableLine and isTableLine", () => {
  it("normalises delimiter rows of any width and alignment to bare triple dashes", () => {
    expect(canonicalTableLine("| :--- | :---: | ---: | --- |")).toBe(
      "|---|---|---|---|",
    );
    expect(canonicalTableLine("| -- | -------- | --- |")).toBe("|---|---|---|");
    expect(canonicalTableLine("|---|---|---|---|---|---|")).toBe(
      "|---|---|---|---|---|---|",
    );
  });

  it("handles escaped pipes, escaped brackets, <br> variants and stays idempotent on escaped backslashes", () => {
    const raw =
      "| 1a   | \\[ENG-2\\] Title \\| part   | small | a<br/>b<br />c&#10;d |";
    const once = canonicalTableLine(raw);
    expect(once).toBe(
      "| 1a | [ENG-2] Title &#124; part | small | a<br>b<br>c<br>d |",
    );
    expect(canonicalTableLine(once)).toBe(once);

    const escapedBackslash = "| 1 | path\\\\[0\\\\] | small |";
    const onceEsc = canonicalTableLine(escapedBackslash);
    expect(onceEsc).toBe("| 1 | path[0] | small |");
    expect(canonicalTableLine("| 1 | path\\[0\\] | small |")).toBe(onceEsc);
    expect(canonicalTableLine(onceEsc)).toBe(onceEsc);
  });

  it("distinguishes a trailing escaped pipe from a table row terminator", () => {
    expect(isTableLine("| a | b |")).toBe(true);
    expect(isTableLine("| a | b \\|")).toBe(false);
    expect(isTableLine("| a | b \\\\|")).toBe(true);
  });
});

describe("canonicalRenderBody", () => {
  it("normalises +, * and - bullets with 2-space, 4-space and tab nesting and preserves depth", () => {
    const a = [
      "### Notes",
      "",
      "- top one",
      "  - child a",
      "    - grand",
      "  - child b",
      "- top two",
    ].join("\n");
    const b = [
      "### Notes",
      "",
      "+ top one",
      "    * child a",
      "\t\t\t+ grand",
      "    * child b",
      "",
      "*   top two",
    ].join("\n");
    expect(canonicalRenderBody(b)).toBe(canonicalRenderBody(a));
    expect(canonicalRenderBody(canonicalRenderBody(b))).toBe(
      canonicalRenderBody(a),
    );
  });

  it("collapses blank lines inserted between consecutive plan-epic-edge lines", () => {
    const tight = [
      "### Steps",
      "",
      "`plan-epic-edge:aaa`",
      "`plan-epic-edge:bbb`",
    ].join("\n");
    const spaced = [
      "### Steps",
      "",
      "`plan-epic-edge:aaa`",
      "",
      "`plan-epic-edge:bbb`",
    ].join("\n");
    expect(canonicalRenderBody(spaced)).toBe(canonicalRenderBody(tight));
  });

  it("does not treat an inline triple-backtick code span at line start as a fenced code block", () => {
    const withSpan = [
      "```code``` inline mention",
      "",
      "| Step | Issue |",
      "| ---- | ----- |",
      "| 1    | ENG-2 |",
    ].join("\n");
    const canonical = canonicalRenderBody(withSpan);
    expect(canonical).toContain("|---|---|");
    expect(canonical).toContain("| 1 | ENG-2 |");
  });
});
