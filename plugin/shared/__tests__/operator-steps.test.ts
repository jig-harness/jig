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

  test("the ops check decides only when the issue owes a step", async () => {
    const asks: string[] = [];
    const answer = (issue: typeof plain, check: object) =>
      closingAnswer(issue, "ops", async () => {
        asks.push("asked");
        return check as never;
      });
    // An issue that owes nothing closes without asking the check, whatever it
    // would have answered.
    for (const check of [
      { status: "incomplete", evidence: "No entries" },
      { status: "unchecked", reason: "it timed out" },
    ]) {
      asks.length = 0;
      expect(await answer(plain, check)).toEqual({ closes: true });
      expect(asks).toEqual([]);
    }
    // An owed label or an unticked operator checklist asks the check, and only
    // a complete answer with evidence closes.
    const checklist = {
      labels: ["bug"],
      body: "## Operator Checklist\n- [ ] Rotate the key",
    };
    for (const issue of [owing, checklist]) {
      expect(
        await answer(issue, { status: "complete", evidence: "Run 5" }),
      ).toEqual({ closes: true, checked: true });
      expect(
        await answer(issue, { status: "incomplete", evidence: "No run" }),
      ).toMatchObject({
        closes: false,
        why: expect.stringContaining("not complete"),
      });
      expect(
        await answer(issue, { status: "unchecked", reason: "it timed out" }),
      ).toMatchObject({
        closes: false,
        why: expect.stringContaining("no usable answer"),
      });
    }
    expect(asks).toHaveLength(6);
  });
});
