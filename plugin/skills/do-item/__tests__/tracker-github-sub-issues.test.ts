import { expect, it } from "bun:test";
import { conn, gitHub, issueNode, oneIssue } from "./github-fixtures.ts";

const subIssueStates = (state: "OPEN" | "CLOSED", start = 10) =>
  Array.from({ length: 100 }, (_, i) => ({ id: `i${start + i}`, state }));

it("keeps assigned siblings when one epic's sub-issue pages exceed the read limit", async () => {
  const { t, calls } = gitHub((call) => {
    if (call.op === "TrackerIssues")
      return {
        repository: {
          issues: conn([
            issueNode({
              number: 1,
              assignee: "alex",
              extra: { subIssues: conn(subIssueStates("CLOSED"), "1") },
            }),
            issueNode({
              number: 2,
              assignee: "alex",
              extra: { subIssues: conn(subIssueStates("CLOSED"), "1") },
            }),
            issueNode({
              number: 3,
              assignee: "alex",
              extra: { subIssues: conn([]) },
            }),
          ]),
        },
      };
    if (call.variables.number === 2)
      return {
        repository: {
          issue: { subIssues: conn([{ id: "last", state: "OPEN" }]) },
        },
      };
    const page = Number(call.variables.after);
    return {
      repository: {
        issue: {
          subIssues: conn(
            subIssueStates("CLOSED", page * 100 + 10),
            String(page + 1),
          ),
        },
      },
    };
  });
  const rows = await t.assignedIssues("alex", ["todo"]);
  expect(rows).toMatchObject([
    { identifier: "#1", hasChildren: true, truncated: ["subIssues"] },
    {
      identifier: "#2",
      hasChildren: true,
      hasOpenChildren: true,
      truncated: [],
    },
    { identifier: "#3", hasOpenChildren: false, truncated: [] },
  ]);
  expect(
    calls
      .filter(({ variables }) => variables.number === 1)
      .map(({ variables }) => variables.after),
  ).toEqual(["1", "2", "3"]);
  expect(calls[0]?.query).toContain("subIssuesSummary { total }");
});

it("reads full epic details past the first 100 sub-issues", async () => {
  const children = Array.from({ length: 101 }, (_, i) =>
    issueNode({ number: i + 2, state: "CLOSED" }),
  );
  const { t, calls } = gitHub((call) =>
    call.op === "TrackerIssue"
      ? oneIssue(
          issueNode({
            number: 1,
            labels: ["epic"],
            extra: {
              subIssuesSummary: { total: 101 },
              subIssues: conn(children.slice(0, 100), "last"),
            },
          }),
        )
      : { repository: { issue: { subIssues: conn(children.slice(100)) } } },
  );
  expect((await t.getIssue("#1"))?.children).toHaveLength(101);
  expect(calls.map(({ variables }) => variables.after)).toEqual([
    undefined,
    "last",
  ]);
});
