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
});

describe("closingAnswer", () => {
  const plain = { labels: ["bug"], body: "- [ ] A criterion" };
  const owing = { labels: ["Ops"], body: "" };

  test("an issue without a step closes, and one with the label does not", async () => {
    expect(await closingAnswer(plain, "ops")).toEqual({ closes: true });
    expect(await closingAnswer(owing, "ops")).toMatchObject({ closes: false });
    expect(owedStep(owing, "manual-ops")).toBeUndefined();
  });

  test("only a complete answer of the ops check closes", async () => {
    const answer = (issue: typeof plain, check: object) =>
      closingAnswer(issue, "ops", async () => check as never);
    expect(
      await answer(owing, { status: "complete", evidence: "Run 5" }),
    ).toEqual({ closes: true, evidence: "Run 5" });
    expect(
      await answer(plain, { status: "incomplete", evidence: "No run" }),
    ).toMatchObject({ closes: false, why: expect.stringContaining("No run") });
    expect(
      await answer(plain, { status: "unchecked", reason: "it timed out" }),
    ).toMatchObject({
      closes: false,
      why: expect.stringContaining("timed out"),
    });
  });
});
