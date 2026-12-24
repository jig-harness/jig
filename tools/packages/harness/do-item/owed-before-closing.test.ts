/** The guard of the post-merge move to `done`: which merged issues still owe an operator step. */
import { expect, test } from "bun:test";
import { owedBeforeClosing } from "../../../../packages/harness/src/skills/do-item/lib/owed-before-closing.ts";
import { markdownToAdf } from "../../../../packages/harness/src/shared/tracker/jira/adf.ts";
import { linearTracker } from "../../../../packages/harness/src/shared/tracker/linear.ts";
import {
  conn,
  gitHub,
  issueNode,
  oneIssue,
} from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";
import {
  issue as jiraIssue,
  jira,
  page as jiraPage,
  routes,
} from "../../../../plugin/shared/__tests__/tracker/jira-fixtures.ts";
import type { RunResult } from "../../../../plugin/shared/proc.ts";
import { parseTrackerConfig } from "../../../../plugin/shared/tracker/config.ts";
import type { Issue, Tracker } from "../../../../plugin/shared/tracker/port.ts";
import { FakeLinear, fakeIssue } from "../plan-epic/adapter-linear-fixtures.ts";

const CHECKED = { plan_epic: { ops_check_command: "bun ops.ts" } };

async function guard(
  issue: Partial<Pick<Issue, "labels" | "description">> & { type?: string },
  overlay = {},
  stdout = "",
) {
  return checkClose(
    {
      getIssue: async () =>
        ({
          identifier: "#5",
          labels: [],
          description: "",
          state: { name: "", type: issue.type ?? "started" },
          ...issue,
        }) as unknown as Issue,
    },
    "#5",
    overlay,
    stdout,
  );
}

async function checkClose(
  tracker: Pick<Tracker, "getIssue">,
  key: string,
  overlay: Record<string, unknown>,
  stdout: string,
) {
  const asked: string[][] = [];
  const refused = await owedBeforeClosing(
    tracker,
    key,
    overlay,
    "manual-ops",
    async (argv) => {
      asked.push(argv);
      return { code: 0, stdout, stderr: "" } as RunResult;
    },
  );
  return { refused, asked };
}

test("an issue that owes a step is sent to ops_pending with its open steps", async () => {
  expect((await guard({ labels: ["manual-ops"] })).refused).toMatchObject({
    moveTo: "ops_pending",
    refused: expect.stringContaining("manual-ops"),
  });
  const { refused } = await guard({
    description: "## Operator Checklist\n- [ ] Rotate the key",
  });
  expect(refused?.steps).toEqual(["Rotate the key"]);
});

test("an issue that owes nothing, or is closed already, is left to the move", async () => {
  const open = await guard({ description: "- [ ] A criterion" });
  expect(open).toEqual({ refused: null, asked: [] });
  const closed = { labels: ["manual-ops"], type: "completed" };
  expect(await guard(closed, CHECKED)).toEqual({ refused: null, asked: [] });
});

test("the ops check decides only when the issue owes a step", async () => {
  const answer = (complete: boolean) =>
    JSON.stringify({ complete, evidence: "Run 5" });
  const complete = await guard(
    { labels: ["manual-ops"] },
    CHECKED,
    answer(true),
  );
  expect(complete).toEqual({ refused: null, asked: [["bun", "ops.ts", "#5"]] });
  for (const issue of [
    { labels: ["manual-ops"] },
    { description: "## Operator Checklist\n- [ ] Rotate the key" },
  ])
    for (const stdout of [answer(false), ""])
      expect((await guard(issue, CHECKED, stdout)).refused).toMatchObject({
        moveTo: "ops_pending",
      });
  for (const stdout of [answer(false), ""])
    expect(await guard({}, CHECKED, stdout)).toEqual({
      refused: null,
      asked: [],
    });
  await expect(
    guard({}, { plan_epic: { ops_check_command: 3 } }),
  ).rejects.toThrow("plan_epic.ops_check_command must be");
});

test("a malformed plan_epic section refuses a post-merge close", async () => {
  await expect(guard({}, { plan_epic: ["invalid"] })).rejects.toThrow(
    "plan_epic must be a mapping",
  );
});

const INCOMPLETE = '{"complete":false,"evidence":"pending"}';

const issueReads = [
  {
    name: "GitHub",
    key: "#5",
    tracker: (description: string | null | undefined) =>
      gitHub(() =>
        oneIssue(
          issueNode({
            number: 5,
            extra: { subIssues: conn([]), body: description },
          }),
        ),
      ).t,
  },
  {
    name: "Linear",
    key: "ENG-5",
    tracker: (description: string | null | undefined) => {
      const item = fakeIssue("ENG-5", { labels: [] });
      (item as { description: unknown }).description = description;
      return linearTracker({
        team: "ENG",
        states: parseTrackerConfig({
          issue_tracker: { adapter: "linear", team: "ENG" },
        }).states,
        transport: new FakeLinear([item]).transport,
      });
    },
  },
  {
    name: "Jira",
    key: "ENG-5",
    tracker: (description: string | null | undefined) =>
      jiraRead({ description }),
  },
];

function jiraRead(fields: Record<string, unknown>) {
  return jira(
    routes({
      "GET issue/ENG-5": jiraIssue({ key: "ENG-5", fields }),
      "POST search/jql": jiraPage(),
    }),
  ).t;
}

for (const { name, key, tracker } of issueReads) {
  test(`${name} close asks the check when the description is missing`, async () => {
    const unread = await checkClose(
      tracker(undefined),
      key,
      CHECKED,
      INCOMPLETE,
    );
    expect(unread.asked).toEqual([["bun", "ops.ts", key]]);
    expect(unread.refused?.moveTo).toBe("ops_pending");
  });

  test(`${name} close skips the check when the description is explicitly empty`, async () => {
    for (const description of [null, ""])
      expect(
        await checkClose(tracker(description), key, CHECKED, INCOMPLETE),
      ).toEqual({ refused: null, asked: [] });
  });
}

test("Jira close asks the check when the description is malformed", async () => {
  for (const description of [
    false,
    42,
    ["text"],
    {},
    { type: "paragraph", content: [] },
    { type: "doc" },
    { type: "doc", content: "text" },
    { type: "doc", content: [{ text: "Done" }] },
    { type: "doc", content: [{ type: "paragraph", content: {} }] },
    { type: "doc", content: [{ type: "text", text: 42 }] },
    { type: "doc", content: [{ type: "text", text: "a", marks: [{}] }] },
  ]) {
    const unread = await checkClose(
      jiraRead({ description }),
      "ENG-5",
      CHECKED,
      INCOMPLETE,
    );
    expect(unread.asked).toEqual([["bun", "ops.ts", "ENG-5"]]);
    expect(unread.refused?.moveTo).toBe("ops_pending");
  }
});

/** Documents that render, each with a part missing, misplaced or unknown. */
const PARTIAL: Record<string, unknown[]> = {
  "text without its text": [{ type: "paragraph", content: [{ type: "text" }] }],
  "an empty text": [
    { type: "paragraph", content: [{ type: "text", text: "" }] },
  ],
  "text outside a block": [{ type: "text", text: "Done" }],
  "a list without its items": [{ type: "bulletList" }],
  "a list item of another type": [
    { type: "taskList", content: [{ type: "listItem", content: [] }] },
  ],
  "a task without its state": [
    { type: "taskList", content: [{ type: "taskItem", content: [] }] },
  ],
  "a heading without its level": [{ type: "heading", content: [] }],
  "a heading of no known level": [{ type: "heading", attrs: { level: 7 } }],
  "a link without its address": [
    {
      type: "paragraph",
      content: [{ type: "text", text: "a", marks: [{ type: "link" }] }],
    },
  ],
  "a node without its attributes": [
    { type: "paragraph", content: [{ type: "status" }] },
  ],
  "a date out of range": [
    {
      type: "paragraph",
      content: [{ type: "date", attrs: { timestamp: "9e99" } }],
    },
  ],
  "an unknown node": [{ type: "extension", attrs: {} }],
  "a node named like an object member": [{ type: "constructor" }],
};

for (const [what, content] of Object.entries(PARTIAL))
  test(`Jira close asks the check for ${what}, and keeps the rest`, async () => {
    const shown = { type: "text", text: "Shown" };
    const tracker = jiraRead({
      description: {
        type: "doc",
        version: 1,
        content: [{ type: "paragraph", content: [shown] }, ...content],
      },
    });
    const unread = await checkClose(tracker, "ENG-5", CHECKED, INCOMPLETE);
    expect(unread.asked).toEqual([["bun", "ops.ts", "ENG-5"]]);
    expect(unread.refused?.moveTo).toBe("ops_pending");
    expect((await tracker.getIssue("ENG-5"))?.description).toStartWith("Shown");
  });

test("Jira close skips the check for a readable ADF description", async () => {
  const text = { type: "text", text: "Done" };
  const marked = { ...text, marks: [{ type: "link", attrs: { href: "u" } }] };
  for (const content of [
    [{ type: "paragraph", content: [text] }],
    [{ type: "heading", attrs: { level: 2 }, content: [marked] }],
    [{ type: "paragraph" }, { type: "codeBlock" }, { type: "rule" }],
    markdownToAdf(
      "# A\n\n- b\n  1. c\n\n> d\n\n```ts\ne\n```\n\n| f | g |\n| --- | --- |\n| h |  |\n\n- [x] i",
    ).content,
    [],
  ]) {
    const description = { type: "doc", version: 1, content };
    expect(
      await checkClose(jiraRead({ description }), "ENG-5", CHECKED, INCOMPLETE),
    ).toEqual({ refused: null, asked: [] });
  }
});

test("Jira close asks the check when labels are missing", async () => {
  const unread = await checkClose(
    jiraRead({ labels: undefined }),
    "ENG-5",
    CHECKED,
    INCOMPLETE,
  );
  expect(unread.asked).toEqual([["bun", "ops.ts", "ENG-5"]]);
  expect(unread.refused?.moveTo).toBe("ops_pending");
});
