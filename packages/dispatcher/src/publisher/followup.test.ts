// Scope: which writes of a follow-up its owner is asked to approve, and what is
// left out by name.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareFollowup } from "./followup.ts";
import { marksOf } from "./marks.ts";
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
      baseBranch: "stable",
      text,
      mergedAtMs: 1,
    }),
    issue: async () => ({ isClosed, revision: 1 }),
    filed: seen,
    commented: seen,
  } as unknown as Tracker;
  const prepared = await prepareFollowup(CLAIM, 41, proposal, scratch, {
    isReverted: async () => isReverted,
    isTaken: async () => false,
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
    "Closes #123. Part of example-owner/sample#12",
  ]) {
    const { actions, leftOut } = await prepare([CLOSE], { text });
    expect(actions).toEqual(["comment"]);
    expect(leftOut).toEqual([expect.stringContaining("only part of #12")]);
  }
  for (const text of ["", "Part of #123.", "Part of #12. Fixes #12."])
    expect((await prepare([CLOSE], { text })).actions).toContain(
      "state-transition",
    );
  const elsewhere = await prepare([CLOSE], { managedBase: "main" });
  expect(elsewhere.actions).toEqual(["comment"]);
  expect(elsewhere.leftOut).toEqual([
    "The merge went into stable and not into main, so the issue is not closed",
  ]);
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

test("what a Linear merge leaves for later stands in its comment", async () => {
  const item = { sourceInstanceId: "org", itemId: "12" };
  const { actions, body, leftOut } = await prepare(
    [
      { ...item, action: "create-followup", title: "Retry", comment: "Later." },
      { ...item, action: "comment", comment: "Merged." },
    ],
    { issueWorkId: "issue:org:team:12" },
  );
  expect(actions).toEqual(["comment"]);
  expect(body).toContain("Merged.");
  expect(body).toContain("### Retry\n\nLater.");
  expect(leftOut).toEqual([expect.stringContaining('"Retry"')]);
});
