import { describe, expect, test } from "bun:test";
import { closingAnswer, owedStep, untickedSteps } from "../operator-steps.ts";

describe("untickedSteps", () => {
  test("reads the open boxes of the operator checklist and no others", () => {
    expect(
      untickedSteps(
        [
          "## Acceptance criteria",
          "- [ ] Tests pass",
          "## **Operator Checklist** ##",
          "- [x] Tell support",
          "- [ ] Rotate the key",
          "  1. [ ] Restart the service",
          "### In production",
          "* [ ] ",
          "```md",
          "- [ ] An example",
          "```",
          "> - [ ] A quote",
          "- [ ](https://example.test) A link",
          "## Notes",
          "- [ ] Later",
          "# Manual steps:",
          "+ [ ] Announce it",
        ].join("\n"),
      ),
    ).toEqual([
      "Rotate the key",
      "Restart the service",
      "(a step without a text)",
      "Announce it",
    ]);
  });
  test("reads setext headings and ignores hidden boxes", () => {
    expect(
      untickedSteps(
        [
          "Operator Checklist",
          "==================",
          "- [ ] Visible",
          "<!--",
          "## Notes",
          "- [ ] Hidden",
          "-->",
          "- [ ] Also visible",
          "",
          "Notes",
          "=====",
          "- [ ] Unrelated",
        ].join("\n"),
      ),
    ).toEqual(["Visible", "Also visible"]);
  });
});

describe("closingAnswer", () => {
  const plain = { labels: ["bug"], body: "- [ ] A criterion" };
  const owing = { labels: ["Ops"], body: "" };

  test("an issue without a step closes, and one with the label does not", async () => {
    expect(await closingAnswer(plain, "ops")).toEqual({ closes: true });
    expect(await closingAnswer(owing, "ops")).toMatchObject({ closes: false });
    expect(owedStep(owing, "manual-ops")).toBeUndefined();
    const unread = { labels: [], body: "", bodyIncomplete: true };
    expect(owedStep(unread, "ops")?.why).toContain("its description");
  });

  test("only a complete answer of the ops check closes", async () => {
    const answer = (issue: typeof plain, check: object) =>
      closingAnswer(issue, "ops", async () => check as never);
    expect(
      await answer(owing, { status: "complete", evidence: "Run 5" }),
    ).toEqual({ closes: true, checked: true });
    expect(
      await answer(plain, { status: "incomplete", evidence: "No run" }),
    ).toMatchObject({
      closes: false,
      why: expect.stringContaining("not complete"),
    });
    expect(
      await answer(plain, { status: "unchecked", reason: "it timed out" }),
    ).toMatchObject({
      closes: false,
      why: expect.stringContaining("no usable answer"),
    });
  });
});
