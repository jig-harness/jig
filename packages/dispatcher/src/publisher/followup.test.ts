// Scope: which writes of a follow-up its owner is asked to approve, and what is
// left out by name.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareFollowup } from "./followup.ts";
import { marksOf } from "./marks.ts";
import { closingRules } from "./operator-steps.ts";
import type { OpsCheck } from "../../../../plugin/shared/ops-check.ts";
import { person } from "./problem.ts";
import { digestOf, type Proposal } from "./proposal.ts";
import type { Tracker } from "./tracker.ts";

const scratch = mkdtempSync(join(tmpdir(), "jig-followup-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const REPO = "example-owner/sample";
const MERGE = "a".repeat(40);
const CLAIM = {
  workId: "pull:github.com:1001:41",
  attempt: 1,
  leaseId: "lease",
  evidenceRevision: 1,
  authorityGeneration: 1,
  repo: REPO,
  baseSha: MERGE,
  followup: { prNumber: 41 },
};
const ITEM = { sourceInstanceId: REPO, itemId: "12" };
const CLOSE = { ...ITEM, action: "state-transition", state: "closed" };

type Status = "settled" | "skipped" | "blocked";

async function prepare(
  updates: readonly object[],
  {
    tracker = "settled" as Status,
    isReverted = false,
    isClosed = false,
    marks = [] as readonly string[],
    text = "Closes #12.",
    managedBase = "stable",
    issueWorkId = undefined as string | undefined,
    issueKey = undefined as string | undefined,
    labels = [] as readonly string[],
    issueBody = "",
    config = undefined as string | null | undefined,
    opsCheck = undefined as OpsCheck | undefined,
    states = undefined as readonly string[] | undefined,
    closedStates = [] as readonly string[],
    baseBranch = "stable",
    canReadRules = true,
    incompleteFiling = undefined as
      | { readonly title: string; readonly description: string }
      | undefined,
  } = {},
) {
  const artifact = (
    kind: "followup-verdict" | "tracker-update",
    of: object,
  ) => {
    const text = JSON.stringify(of);
    writeFileSync(join(scratch, kind), text);
    const sizeBytes = Buffer.byteLength(text);
    const digest = digestOf(text);
    return { artifactId: kind, kind, relativePath: kind, digest, sizeBytes };
  };
  const proposal = {
    workId: CLAIM.workId,
    attempt: 1,
    evidenceRevision: 1,
    mergeSha: MERGE,
    settledArms: [],
    artifacts: [
      artifact("followup-verdict", {
        mergeSha: MERGE,
        settledArms: [
          { armId: "tracker", status: tracker },
          { armId: "deferrals", status: "settled" },
        ],
        summary: "All of it is there.",
      }),
      ...(updates.length ? [artifact("tracker-update", { updates })] : []),
    ],
    usage: { inputTokens: 1, outputTokens: 1 },
    summary: "Did it.",
  } as unknown as Proposal;
  const seen = async (...asked: (string | number)[]) =>
    marks.some((mark) =>
      asked.some(
        (prefix) => typeof prefix === "string" && mark.startsWith(prefix),
      ),
    )
      ? { revision: 1 }
      : undefined;
  const shown = {
    merge: async () => ({
      issue: "12",
      baseBranch,
      text,
      mergedAtMs: 1,
    }),
    issue: async (_issue: string, state?: string) => {
      if (state && states && !states.includes(state))
        throw person("linear-state-ambiguous");
      return { isClosed, revision: 1, labels, body: issueBody, issueKey };
    },
    canPark: async (_issue: string, state: string) => {
      await shown.issue(_issue, state);
      return !closedStates.includes(state);
    },
    filed: seen,
    incompleteFiling: async () => incompleteFiling,
    commented: seen,
  } as unknown as Tracker;
  const asked: unknown[] = [];
  const prepared = await prepareFollowup(CLAIM, 41, proposal, scratch, {
    isReverted: async () => isReverted,
    isTaken: async () => false,
    rules: async () => {
      if (!canReadRules) throw new Error("managed base unavailable");
      return {
        ...closingRules(
          config,
          issueWorkId !== undefined,
          async (...question) => {
            asked.push(question);
            return (
              opsCheck ?? { status: "unchecked", reason: "nobody answers" }
            );
          },
        ),
        baseSha: MERGE,
      };
    },
    tracker: shown,
    managedBase,
    directory: scratch,
    origin: "https://github.com",
    ...(issueWorkId ? { issueWorkId } : {}),
  });
  const { writes, leftOut } = prepared.followup;
  return {
    ...prepared,
    writes,
    actions: writes.map((one) => one.action),
    leftOut,
    asked,
  };
}

test("only a comment is written when the agent asks for nothing", async () => {
  const { body, actions, leftOut, baseBranch } = await prepare([]);
  expect(body).toBe("All of it is there.");
  expect(actions).toEqual(["comment"]);
  expect(leftOut).toEqual([]);
  expect(baseBranch).toBe("stable");
});

test("an issue the agent did not settle, or whose merge was reverted, stays open", async () => {
  expect((await prepare([CLOSE])).actions).toEqual([
    "comment",
    "state-transition",
  ]);
  for (const status of ["blocked", "skipped"] as const) {
    const unsettled = await prepare([CLOSE], { tracker: status });
    expect(unsettled.actions).toEqual(["comment"]);
    expect(unsettled.leftOut).toEqual([
      `The agent did not settle "tracker": ${status}`,
    ]);
  }
  const reverted = await prepare([CLOSE], { isReverted: true, isClosed: true });
  expect(reverted.actions).toEqual(["comment"]);
  expect(reverted.body).toContain("reverted");
  expect(reverted.leftOut).toHaveLength(2);
});

test("an issue that the merge does not finish stays open", async () => {
  for (const text of [
    "Part of #12.",
    "part of: [#12](https://example.test/12)",
    "Part of https://example.test/example-owner/sample/issues/12",
    "Closes #123.\nPart of example-owner/sample#12",
  ]) {
    const { actions, leftOut } = await prepare([CLOSE], { text });
    expect(actions).toEqual(["comment"]);
    expect(leftOut).toEqual([expect.stringContaining("only part of #12")]);
  }
  for (const text of [
    "",
    "Part of #123.",
    "Part of #12. Fixes #12.",
    "Supersedes the forecast part of #12.",
    "**Supersedes the forecast part of #12.**",
  ])
    expect((await prepare([CLOSE], { text })).actions).toContain(
      "state-transition",
    );
  const elsewhere = await prepare([CLOSE], { managedBase: "main" });
  expect(elsewhere.actions).toEqual(["comment"]);
  expect(elsewhere.leftOut).toEqual([
    "The merge went into stable and not into main, so the issue is not closed",
  ]);
});

/** Whether a merge with each description leaves its issue open as partial. */
const partial = async (
  texts: readonly string[],
  tracker: { issueWorkId?: string; issueKey?: string } = {},
) =>
  Object.fromEntries(
    await Promise.all(
      texts.map(async (text) => {
        const close = tracker.issueWorkId
          ? { ...CLOSE, sourceInstanceId: "org" }
          : CLOSE;
        const { leftOut } = await prepare([close], { ...tracker, text });
        return [text, leftOut.some((one) => one.includes("only part of"))];
      }),
    ),
  );

const all = (texts: readonly string[], is: boolean) =>
  Object.fromEntries(texts.map((text) => [text, is]));

test("every key of a Part of list keeps its issue open", async () => {
  const listed = [
    "Part of #123, #12",
    "Part of: #123, #124, and #12.",
    "Part of #123 & example-owner/sample#12",
    "Part of [#123](https://example.test/123) and [#12](https://example.test/12)",
    "Part of https://example.test/issues/123, https://example.test/issues/12",
  ];
  expect(await partial(listed)).toEqual(all(listed, true));
  const unlisted = [
    "Part of #123, #124",
    "Part of #123, which leaves #12 done.",
    "Part of #123 and 12 more",
    "Part of #12\nCloses #123, #12",
  ];
  expect(await partial(unlisted)).toEqual(all(unlisted, false));

  const linear = { issueWorkId: "issue:org:team:12", issueKey: "ENG-12" };
  const keyed = [
    "Part of ENG-123, ENG-12",
    "Part of https://linear.example.test/issue/ENG-123/some-title and ENG-12",
  ];
  expect(await partial(keyed, linear)).toEqual(all(keyed, true));
  const others = ["Part of ENG-123, ENG-124", "Part of ENG-123, OPS-12"];
  expect(await partial(others, linear)).toEqual(all(others, false));
});

test("only what a description shows says how it links its issue", async () => {
  const hidden = [
    "```\nPart of #12\n```",
    "~~~md\nPart of #12\n~~~",
    "<!--\nPart of #12\n-->",
    "`Part of #12`",
    "    Part of #12",
    "> Part of #12",
  ];
  expect(await partial(hidden)).toEqual(all(hidden, false));
  const shown = [
    "```\nan example\n```\nPart of #12",
    "<!-- a note -->\r\nPart of #12",
    "```\nCloses #12\n```\nPart of #12",
    "<!--\nCloses #12\n-->\nPart of #12",
  ];
  expect(await partial(shown)).toEqual(all(shown, true));
});

test("only this repository's issue can override a Part of declaration", async () => {
  const elsewhere = [
    "Part of #12\nCloses #123, example-owner/other#12",
    "Part of #12\nCloses #123, https://github.com/example-owner/other/issues/12",
    "Part of #12\nCloses #123, https://github.com/example-owner/sample/pull/12",
  ];
  expect(await partial(elsewhere)).toEqual(all(elsewhere, true));
  const here = [
    "Part of #12\nCloses #123, example-owner/sample#12",
    "Part of #12\nCloses #123, https://github.com/example-owner/sample/issues/12",
  ];
  expect(await partial(here)).toEqual(all(here, false));
});

test("whatever is not written is named", async () => {
  const file = { ...ITEM, action: "create-followup", comment: "Later." };
  const { filed, comment } = marksOf(scratch, REPO, 41, MERGE);
  const { writes, leftOut } = await prepare(
    [
      { ...file, title: "One", assignee: "somebody" },
      { ...file, title: "One", comment: "Another text." },
      { ...file, title: "Two" },
      { ...file, title: "Three", itemId: "13" },
      { ...ITEM, action: "state-transition", state: "reopened" },
      { ...CLOSE, itemId: "13" },
      { ...file, sourceInstanceId: "other/repo", title: "Elsewhere" },
      { ...ITEM, action: "assign", assignee: "somebody" },
    ],
    { marks: [filed("Two"), comment] },
  );
  expect(writes).toEqual([]);
  const named = [
    "#13",
    "reopened",
    "state-transition on",
    "other/repo",
    "assign",
    '"One" has no assignee',
    "already filed one",
    "already wrote one",
  ];
  expect(leftOut).toEqual(named.map((text) => expect.stringContaining(text)));
});

test("combine all deferrals for the same issue into one filing", async () => {
  const file = { ...ITEM, action: "create-followup" };
  const { writes } = await prepare([
    { ...file, title: "First", comment: "The first deferral." },
    { ...file, title: "Second", comment: "The second deferral." },
    CLOSE,
  ]);
  expect(writes.map(({ action }) => action)).toEqual([
    "create-followup",
    "comment",
    "state-transition",
  ]);
  expect(writes[0]).toMatchObject({
    title: "First",
    body: expect.stringContaining(
      "The first deferral.\n\n### Second\n\nThe second deferral.",
    ),
  });
});

test("a comment that GitHub would refuse is refused before anything is written", async () => {
  const comment = "x".repeat(16_000);
  const said = { ...ITEM, action: "comment", comment };
  await expect(prepare([said, said, said, said])).rejects.toThrow("too long");
});

test("the marks of a merge need this host's secret", () => {
  const elsewhere = join(scratch, "elsewhere");
  const own = marksOf(scratch, REPO, 41, MERGE);
  expect(marksOf(scratch, REPO, 41, MERGE).comment).toBe(own.comment);
  expect(marksOf(elsewhere, REPO, 41, MERGE).comment).not.toBe(own.comment);
});

test("the agent's text notifies nobody, links nowhere else and hides nothing", async () => {
  const text = [
    "Ping @someone, &#64;someone and @example-owner/team.",
    "See [this](https://evil.test/x), <https://evil.test/y> and www.evil.test.",
    "[other](/elsewhere/repo/issues/1) elsewhere/repo#5 elsewhere#5",
    `https://github.com/${REPO}/../../elsewhere/repo/issues/1`,
    "https://github.com/elsewhere/repo/issues/2",
    '<a href="//evil.test">x</a><!-- jig:followup hidden -->',
    "[ref]: //evil.test",
  ].join("\n");
  const { writes } = await prepare([
    {
      ...ITEM,
      action: "create-followup",
      title: "Ask\n@someone",
      comment: text,
    },
    { ...ITEM, action: "comment", comment: text },
  ]);
  const [filed, comment] = writes as readonly {
    title?: string;
    body: string;
  }[];
  expect(filed?.title).not.toMatch(/@\w|\n/);
  for (const { body } of [filed, comment] as readonly { body: string }[]) {
    const [said = ""] = body.split(
      /\n\n(?:Left over from|<!-- jig:followup [0-9a-f]{32})/,
    );
    expect(said).not.toMatch(/@\w|&#|:\/\/|www\.|\]\(|\]:|<[a-z!/]|\w#\d/i);
    expect(said).toContain("evil.test");
  }
  const own = `See #45, ${REPO}#46 and [it](https://github.com/${REPO}/pull/41).`;
  const kept = await prepare([{ ...ITEM, action: "comment", comment: own }]);
  expect(kept.body).toBe(own);
});

test("what a retry leaves for later is kept when an earlier try filed the issue", async () => {
  const file = { ...ITEM, action: "create-followup", comment: "Found later." };
  const { filed, comment } = marksOf(scratch, REPO, 41, MERGE);
  const first = await prepare([{ ...file, title: "Second" }], {
    marks: [filed("First")],
  });
  expect(first.actions).toEqual(["comment"]);
  expect(first.body).toContain("### Second\n\nFound later.");
  const said = await prepare([{ ...file, title: "Second" }], {
    marks: [filed("First"), comment],
  });
  expect(said.actions).toEqual([]);
  expect(said.leftOut).toContainEqual(expect.stringContaining('"Second"'));
});

test("what a Linear merge leaves for later is filed and linked in its comment", async () => {
  const item = { sourceInstanceId: "org", itemId: "12" };
  const { actions, body, leftOut, writes } = await prepare(
    [
      { ...item, action: "create-followup", title: "Retry", comment: "Later." },
      { ...item, action: "comment", comment: "Merged." },
    ],
    { issueWorkId: "issue:org:team:12" },
  );
  expect(actions).toEqual(["create-followup", "comment"]);
  expect(leftOut).toEqual([]);
  expect(body).toContain("Merged.");
  expect(body).toContain("### Retry\n\nLater.");
  expect(writes[1]).toMatchObject({
    action: "comment",
    filedLink: {
      block:
        "Left for later, and not filed as an issue:\n\n### Retry\n\nLater.",
      title: "Retry",
    },
  });
});

test("a Linear retry keeps newly discovered deferrals when an earlier try filed an issue", async () => {
  const item = { sourceInstanceId: "org", itemId: "12" };
  const { filed } = marksOf(scratch, REPO, 41, MERGE);
  const { actions, body, leftOut, writes } = await prepare(
    [
      {
        ...item,
        action: "create-followup",
        title: "Second",
        comment: "Found later.",
      },
      { ...item, action: "comment", comment: "Merged." },
    ],
    { issueWorkId: "issue:org:team:12", marks: [filed("First")] },
  );
  expect(actions).toEqual(["comment"]);
  expect(body).toContain("Left for later, and not filed as an issue:");
  expect(body).toContain("### Second\n\nFound later.");
  expect(writes[0]).toBeDefined();
  expect("filedLink" in (writes[0] ?? {})).toBe(false);
  expect(leftOut).toContainEqual(expect.stringContaining('"Second"'));
});

test("an incomplete Linear filing recovers its relation and keeps new deferrals in the comment", async () => {
  const item = { sourceInstanceId: "org", itemId: "12" };
  const incompleteFiling = {
    title: "Earlier deferral",
    description: "Earlier work.",
  };
  const changed = await prepare(
    [
      {
        ...item,
        action: "create-followup",
        title: "Second",
        comment: "Found later.",
      },
      { ...item, action: "comment", comment: "Merged." },
    ],
    { issueWorkId: "issue:org:team:12", incompleteFiling },
  );
  expect(changed.actions).toEqual(["create-followup", "comment"]);
  expect(changed.writes[0]).toMatchObject({
    action: "create-followup",
    title: "Earlier deferral",
    body: "Earlier work.",
    relatesOnly: true,
  });
  expect(changed.body).toContain("Left for later, and not filed as an issue:");
  expect(changed.body).toContain("### Second\n\nFound later.");
  expect("filedLink" in (changed.writes[1] ?? {})).toBe(false);
  expect(changed.leftOut).toContainEqual(expect.stringContaining('"Second"'));

  const noNew = await prepare(
    [{ ...item, action: "comment", comment: "Merged." }],
    { issueWorkId: "issue:org:team:12", incompleteFiling },
  );
  expect(noNew.actions).toEqual(["create-followup", "comment"]);
  expect(noNew.writes[0]).toMatchObject({
    action: "create-followup",
    title: "Earlier deferral",
  });
  expect("filedLink" in (noNew.writes[1] ?? {})).toBe(false);
});

const PARKING = `issue_tracker:
  states: { in_progress: "state:doing", ops_pending: "state:ops-pending" }
`;
const CHECKED = `${PARKING}plan_epic: { ops_check_command: "bun ops.ts" }\n`;
const CHECKLIST =
  "Ship it.\n\n- [ ] Tests\n\n## Operator checklist\n\n- [x] Tell support\n- [ ] Rotate the key\n\n## Notes\n\n- [ ] Later";

test("an issue that owes an operator step moves to ops-pending with a comment", async () => {
  for (const [issue, says] of [
    [{ labels: ["Manual-Ops"] }, "Add the steps to its description"],
    [{ issueBody: CHECKLIST }, "- [ ] Rotate the key"],
    [{ labels: ["manual-ops"], issueBody: CHECKLIST }, "- [ ] Rotate the key"],
  ] as const) {
    const { writes, body, leftOut, followup } = await prepare([CLOSE], {
      ...issue,
      config: PARKING,
    });
    expect(writes).toEqual([
      expect.objectContaining({ action: "comment" }),
      {
        action: "state-transition",
        state: "state:ops-pending",
        parks: expect.arrayContaining(["state:doing"]),
      },
    ]);
    expect(body).toContain("stays open in state:ops-pending");
    expect(body).toContain(says);
    expect(body).not.toMatch(/Tests|Tell support|Later/);
    expect(leftOut).toEqual([expect.stringContaining("is not closed")]);
    expect(followup.writes[0]).toMatchObject({ operatorSteps: true });
  }
});

test("the ops check decides only when the issue owes a step", async () => {
  const complete = await prepare([CLOSE], {
    config: CHECKED,
    labels: ["manual-ops"],
    issueBody: CHECKLIST,
    opsCheck: { status: "complete", evidence: "PRIVATE " + "x".repeat(61_000) },
  });
  expect(complete.asked).toEqual([[["bun", "ops.ts"], "#12"]]);
  expect(complete.writes.at(-1)).toEqual({
    action: "state-transition",
    state: "closed",
    clearLabels: expect.arrayContaining(["state:doing", "state:ops-pending"]),
  });
  expect(complete.body).toContain("every operator step is complete");
  expect(complete.body).not.toContain("PRIVATE");
  for (const [opsCheck, why] of [
    [
      { status: "incomplete", evidence: "PRIVATE " + "x".repeat(61_000) },
      "is not complete",
    ],
    [{ status: "incomplete", evidence: null }, "is not complete"],
    [
      { status: "unchecked", reason: "PRIVATE diagnostic" },
      "gave no usable answer",
    ],
  ] as const) {
    for (const owed of [{ labels: ["manual-ops"] }, { issueBody: CHECKLIST }]) {
      const { writes, body, asked } = await prepare([CLOSE], {
        config: CHECKED,
        opsCheck,
        ...owed,
      });
      expect(asked).toEqual([[["bun", "ops.ts"], "#12"]]);
      expect(writes.at(-1)).toMatchObject({ state: "state:ops-pending" });
      expect(body).toContain(why);
      expect(body).not.toContain("PRIVATE");
    }
  }
});

test("an issue that owes no step closes without asking the ops check", async () => {
  for (const opsCheck of [
    { status: "incomplete", evidence: "no entries" },
    { status: "unchecked", reason: "it failed" },
  ] as const) {
    const { writes, asked } = await prepare([CLOSE], {
      config: CHECKED,
      opsCheck,
    });
    expect(asked).toEqual([]);
    expect(writes.at(-1)).toEqual({
      action: "state-transition",
      state: "closed",
      clearLabels: expect.arrayContaining(["state:doing", "state:ops-pending"]),
    });
  }
});

test("only an issue that would close is asked about", async () => {
  for (const options of [
    { isReverted: true },
    { isClosed: true },
    { text: "Part of #12." },
    { tracker: "blocked" as const },
  ])
    expect(
      (await prepare([CLOSE], { ...options, config: CHECKED })).asked,
    ).toEqual([]);
  expect((await prepare([], { config: null })).leftOut).toEqual([]);
});

test("the agent may leave the issue waiting for a step it found", async () => {
  for (const state of ["ops_pending", "state:ops-pending"]) {
    const { writes, asked } = await prepare([{ ...CLOSE, state }], {
      config: CHECKED,
      opsCheck: { status: "incomplete", evidence: null },
    });
    expect(writes.at(-1)).toMatchObject({
      state: "state:ops-pending",
      parks: expect.any(Array),
    });
    expect(asked).toEqual([]);
  }
});

test("an issue stays open where the rules or the state cannot be used", async () => {
  for (const config of [
    null,
    "- a list",
    "plan_epic: { ops_check_command: 3 }",
    "plan_epic: [invalid]",
  ]) {
    const { actions, leftOut } = await prepare([CLOSE], { config });
    expect(actions).toEqual(["comment"]);
    expect(leftOut).toEqual([expect.stringContaining("cannot be used")]);
  }
  const board =
    "issue_tracker: { github: { states_from: project, project: 'https://github.com/orgs/example-owner/projects/1' } }";
  const { actions, body, leftOut } = await prepare([CLOSE], {
    config: board,
    labels: ["manual-ops"],
  });
  expect(actions).toEqual(["comment"]);
  expect(body).toContain("stays open, waiting for a step");
  expect(leftOut).toContainEqual(expect.stringContaining("cannot move"));
});

test("a Linear team without an ops-pending state holds the issue in review", async () => {
  const linear = {
    issueWorkId: "issue:org:team:12",
    labels: ["manual-ops"],
    config: "issue_tracker: { adapter: linear }",
  };
  const close = { ...CLOSE, sourceInstanceId: "org" };
  for (const [states, state] of [
    [["Ops Pending", "In Review"], "Ops Pending"],
    [["In Review"], "In Review"],
  ] as const)
    expect(
      (await prepare([close], { ...linear, states })).writes.at(-1),
    ).toEqual({ action: "state-transition", state, parks: [] });
  const none = await prepare([close], { ...linear, states: ["Done"] });
  expect(none.actions).toEqual(["comment"]);
});

test("an ineligible state request leaves the comment independent of the managed base", async () => {
  for (const [update, baseBranch] of [
    [CLOSE, "other"],
    [{ ...CLOSE, itemId: "13" }, "stable"],
  ] as const) {
    const { actions } = await prepare([update], {
      baseBranch,
      canReadRules: false,
    });
    expect(actions).toEqual(["comment"]);
  }
});

test("an issue avoids a closed Linear parking destination", async () => {
  const close = { ...CLOSE, sourceInstanceId: "org" };
  const { writes } = await prepare([close], {
    issueWorkId: "issue:org:team:12",
    labels: ["manual-ops"],
    config: "issue_tracker: { adapter: linear }",
    states: ["Ops Pending", "In Review"],
    closedStates: ["Ops Pending"],
  });
  expect(writes.at(-1)).toMatchObject({ state: "In Review" });
});

test("an ordinary merge comment does not spend the operator explanation", async () => {
  const marks = marksOf(scratch, REPO, 41, MERGE);
  const once = await prepare([CLOSE], {
    config: PARKING,
    labels: ["manual-ops"],
    marks: [marks.comment],
  });
  expect(once.writes[0]).toMatchObject({
    action: "comment",
    operatorSteps: true,
    mark: marks.operatorComment,
  });
  const again = await prepare([CLOSE], {
    config: PARKING,
    labels: ["manual-ops"],
    marks: [marks.comment, marks.operatorComment],
  });
  expect(again.actions).toEqual(["state-transition"]);
});

test("an operator explanation gets its own comment when the ordinary one is full", async () => {
  const { writes } = await prepare(
    [
      CLOSE,
      ...Array.from({ length: 4 }, () => ({
        ...ITEM,
        action: "comment",
        comment: "a".repeat(14_975),
      })),
    ],
    { config: PARKING, issueBody: CHECKLIST },
  );
  expect(writes).toMatchObject([
    { action: "comment" },
    {
      action: "comment",
      operatorSteps: true,
      body: expect.stringContaining("- [ ] Rotate the key"),
    },
    { action: "state-transition", parks: expect.any(Array) },
  ]);
  for (const write of writes)
    if (write.action === "comment")
      expect(write.body.length).toBeLessThanOrEqual(60_000);
});

test("a forge-closed GitHub issue still clears leftover workflow state labels without running ops checks", async () => {
  const withInProgress = `issue_tracker:
  states: { in_progress: "state:in-progress", in_review: "state:in-review" }
plan_epic: { ops_check_command: "bun ops.ts" }
`;
  for (const updates of [[CLOSE], []] as const) {
    const { writes, asked, leftOut } = await prepare(updates, {
      isClosed: true,
      labels: ["area:tracker", "state:in-progress"],
      config: withInProgress,
    });
    expect(asked).toEqual([]);
    expect(leftOut).toEqual([]);
    expect(writes.at(-1)).toEqual({
      action: "state-transition",
      state: "closed",
      alreadyClosed: true,
      clearLabels: expect.arrayContaining([
        "state:in-progress",
        "state:in-review",
      ]),
    });
  }
  // A closed issue without any workflow state label schedules no transition.
  const clean = await prepare([CLOSE], {
    isClosed: true,
    labels: ["area:tracker"],
    config: withInProgress,
  });
  expect(clean.actions).toEqual(["comment"]);
  expect(clean.asked).toEqual([]);
  // Reverted, partial, or unsettled tracker runs leave closed issues untouched.
  for (const options of [
    { isReverted: true },
    { text: "Part of #12." },
    { tracker: "blocked" as const },
  ]) {
    const skipped = await prepare([CLOSE], {
      ...options,
      isClosed: true,
      labels: ["state:in-progress"],
      config: withInProgress,
    });
    expect(skipped.actions).toEqual(["comment"]);
  }
  // Unreadable base config on a closed issue with labels reports why labels stayed.
  for (const badConfig of [null, "ci: { hold_label: 123 }\n"] as const) {
    const unreadable = await prepare([CLOSE], {
      isClosed: true,
      labels: ["state:in-progress"],
      config: badConfig,
    });
    expect(unreadable.actions).toEqual(["comment"]);
    expect(unreadable.leftOut).toEqual([
      expect.stringContaining("state labels are not cleared"),
    ]);
  }
  // Hold labels configured as workflow state labels are never added to clearLabels.
  const withHold = await prepare([CLOSE], {
    isClosed: true,
    labels: ["state:in-progress", "jig:hold"],
    config: `issue_tracker:
  states: { in_progress: "state:in-progress", blocked: "jig:hold", triage: "ops:hold" }
ci:
  hold_label: "ops:hold"
`,
  });
  expect(withHold.writes.at(-1)).toMatchObject({
    action: "state-transition",
    state: "closed",
    alreadyClosed: true,
  });
  const cleared = (
    withHold.writes.at(-1) as { clearLabels?: readonly string[] } | undefined
  )?.clearLabels;
  expect(cleared).toContain("state:in-progress");
  expect(cleared).not.toContain("jig:hold");
  expect(cleared).not.toContain("ops:hold");
});

test("a close keeps the Hub's pickup label whatever its case, and clears one that only starts like it", () => {
  const stateLabelsWith = (pickupLabel?: string) => {
    const rules = closingRules(
      `issue_tracker:
  states: { in_progress: "state:ready", in_review: "state:ready-review" }
`,
      false,
      undefined,
      pickupLabel,
    );
    if ("unreadable" in rules) throw new Error(rules.unreadable);
    return rules.stateLabels;
  };
  expect(stateLabelsWith()).toContain("state:ready");
  const kept = stateLabelsWith("State:Ready");
  expect(kept).not.toContain("state:ready");
  expect(kept).toContain("state:ready-review");
});
