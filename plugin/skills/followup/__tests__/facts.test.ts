import { describe, expect, test } from "bun:test";
import { areasFromPlan, itemOf } from "../scripts/lib/facts.ts";

describe("change-area plan facts", () => {
  test("refuses a parseable but incomplete plan", () => {
    expect(areasFromPlan("{}", "plan")).toMatchObject({ known: false });
  });

  test("keeps a complete plan", () => {
    expect(
      areasFromPlan(
        JSON.stringify({
          seedAreas: ["plugin"],
          areas: ["plugin"],
          postDeploy: [{ area: "plugin", action: "none" }],
        }),
        "plan",
      ),
    ).toEqual({
      known: true,
      seedAreas: ["plugin"],
      areas: ["plugin"],
      postDeploy: [{ area: "plugin", action: "none" }],
    });
  });
});

describe("the items a merge closes", () => {
  const values = { issue_tracker: { adapter: "github" } };

  test("a batch keeps every closing key, in order and once each", () => {
    const read = itemOf(values, "Closes #12\nCloses #15\nCloses #12", "batch");
    expect(read.items.map((i) => i.key)).toEqual(["#12", "#15"]);
    expect(read.item).toEqual(read.items[0] ?? null);
  });

  test("a refs-policy batch reads only issue-link lines", () => {
    const read = itemOf(
      {
        issue_tracker: { adapter: "linear", team: "ENG" },
        pull_requests: { issue_link: "refs" },
      },
      "Related context: Refs ENG-99\nRefs: ENG-12, ENG-13",
      "eng-12-batch",
    );
    expect(read.items.map((item) => item.key)).toEqual(["ENG-12", "ENG-13"]);
  });

  test("does not treat reference prose as a transition target when the configured issue-link policy differs", () => {
    const read = itemOf(
      {
        issue_tracker: { adapter: "linear", team: "ENG" },
        pull_requests: { issue_link: "closes" },
      },
      "Refs ENG-99",
      "eng-12-batch",
    );
    expect(read.items.map((item) => item.key)).toEqual(["ENG-12"]);
  });

  test("does not treat reference prose as a transition target when issue links are disabled", () => {
    const read = itemOf(
      {
        issue_tracker: { adapter: "linear", team: "ENG" },
        pull_requests: { issue_link: "none" },
      },
      "Refs ENG-99",
      "eng-12-batch",
    );
    expect(read.items.map((item) => item.key)).toEqual(["ENG-12"]);
  });

  test("keeps refs rows from a work-batch inventory after its link policy changes", () => {
    const body = [
      "| Issue | Commits | What changed |",
      "| --- | --- | --- |",
      "| Refs ENG-12 | `abc1234` | Keeps the table's inventory |",
      "| Refs ENG-13 | `def5678` | Preserves every batch member |",
    ].join("\n");
    for (const issueLink of ["closes", "none"]) {
      const read = itemOf(
        {
          issue_tracker: { adapter: "linear", team: "ENG" },
          pull_requests: { issue_link: issueLink },
        },
        body,
        "eng-12-batch",
      );
      expect(read.items.map((item) => item.key)).toEqual(["ENG-12", "ENG-13"]);
    }
  });

  test("reads only visible issue cells from a work-batch inventory", () => {
    const body = [
      "```markdown",
      "| Issue | Commits | What changed |",
      "| --- | --- | --- |",
      "| Refs ENG-99 | `abc1234` | An example |",
      "```",
      "<!--",
      "| Issue | Commits | What changed |",
      "| --- | --- | --- |",
      "| Refs ENG-98 | `abc1234` | Another example |",
      "-->",
      "| Issue | Commits | What changed |",
      "| --- | --- | --- |",
      "| Refs ENG-12 | `abc1234` | Refs ENG-97 for context |",
    ].join("\n");
    const read = itemOf(
      {
        issue_tracker: { adapter: "linear", team: "ENG" },
        pull_requests: { issue_link: "closes" },
      },
      body,
      "eng-12-batch",
    );
    expect(read.items.map((item) => item.key)).toEqual(["ENG-12"]);
  });

  test("a refs-policy batch reads qualified GitHub issue-link lines", () => {
    const read = itemOf(
      {
        issue_tracker: {
          adapter: "github",
          github: { repository: "tracker-org/issues" },
        },
        pull_requests: { issue_link: "refs" },
      },
      "Refs tracker-org/issues#12, tracker-org/issues#13",
      "12-batch",
      "code-org/application",
    );
    expect(read.items.map((item) => item.key)).toEqual(["#12", "#13"]);
  });

  test("reads closing and reference links independently in another GitHub issue repository", () => {
    const read = itemOf(
      {
        issue_tracker: {
          adapter: "github",
          github: { repository: "tracker-org/issues" },
        },
        pull_requests: { issue_link: "refs" },
      },
      [
        "Closes tracker-org/issues#12",
        "Refs tracker-org/issues#13",
        "Refs #14",
      ].join("\n"),
      "12-batch",
      "code-org/application",
    );
    expect(read.items.map((item) => item.key)).toEqual(["#12", "#13"]);
  });

  test("does not treat reference links as transition targets for a GitHub tracker using closes", () => {
    const read = itemOf(
      {
        issue_tracker: {
          adapter: "github",
          github: { repository: "code-org/application" },
        },
        pull_requests: { issue_link: "closes" },
      },
      [
        "Closes #12",
        "Closes code-org/application#13",
        "Refs #14, code-org/application#15",
      ].join("\n"),
      "12-batch",
      "code-org/application",
    );
    expect(read.items.map((item) => item.key)).toEqual(["#12", "#13"]);
  });
});
