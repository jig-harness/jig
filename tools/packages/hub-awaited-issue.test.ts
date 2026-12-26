// Scope: a listed author's merge that names a tracker issue the Hub has not
// read: it waits for that issue instead of being followed up for itself.
import { expect, test } from "bun:test";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
  WorkShowReply,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  FOREIGN_REPO_ID,
  LINEAR_PARTITION,
  REPO_ID,
  TEAM,
  WORKSPACE,
} from "./hub-intake-fixture.ts";
import {
  issueAnswer,
  linearAnswer,
  linearIssue,
  list,
  PULL,
  pullAnswer,
  REFRESHED,
  success,
} from "./hub-read-fixture.ts";
import { PULL_WORK, REPO, show } from "./hub-takeover-fixture.ts";
import {
  type Adoption,
  botMerge,
  listsMerge,
  openAdoption,
} from "./hub-adoption-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";

const ISSUE = `issue:${WORKSPACE}:${TEAM}:issue-42`;
const TARGET = {
  partition: LINEAR_PARTITION,
  target: `["${TEAM}","issue-42"]`,
};
const NAMED = { title: "Do it (ENG-42)" };

async function openLinear(repositoryId = String(REPO_ID)) {
  const on = await openAdoption(
    undefined,
    repositoryId !== String(REPO_ID),
    repositoryId,
  );
  expect((await on.store().addPartition(LINEAR_PARTITION)).ok).toBe(true);
  return on;
}

/** What Linear says about the number that a key ends in. */
const numberedAs = (key: string, ...ids: readonly string[]) =>
  success({
    organization: { id: WORKSPACE },
    team: { id: TEAM, key, issues: { nodes: ids.map((id) => ({ id })) } },
  });
const numbered = (...ids: readonly string[]) => numberedAs("ENG", ...ids);

const asked = (on: Adoption, operation: string) =>
  on.reads.requests.filter((request) => request.operation === operation).length;

const workIdOf = (number: number) => PULL_WORK.replace(/\d+$/, String(number));

const issueOf = (on: Adoption, workId = PULL_WORK) =>
  on.store().adoptedMergeSource(workId)?.issue;

async function seesPull(
  on: Adoption,
  number: number,
  more: Record<string, unknown>,
) {
  const target = {
    partition: PULL.partition,
    target: `["pull",${number}]`,
  };
  on.reads.answer("JigPull", () => pullAnswer({ number, ...more }));
  await on.reads.refresher.refresh(target);
  on.scratch.advance(5_000);
  show(on.reads, { more: { number, ...more } });
  await on.reads.refresher.refresh(target);
  await on.look();
}

const underscoreCaseGroups = (prefix: string) =>
  [
    [
      "branch middle",
      [
        // First case runs before the tracker has answered.
        { number: 42, more: { headRefName: `fix_${prefix}-42-details` } },
        { number: 43, more: { headRefName: `fix/${prefix}-43_details` } },
        { number: 44, more: { headRefName: `fix_${prefix}-44_details` } },
      ],
    ],
    [
      "branch start",
      [
        { number: 45, more: { headRefName: `_${prefix}-45` } },
        { number: 46, more: { headRefName: `${prefix}-46_details` } },
        { number: 47, more: { headRefName: `_${prefix}-47_details` } },
      ],
    ],
    [
      "branch end",
      [
        { number: 48, more: { headRefName: `fix_${prefix}-48` } },
        { number: 49, more: { headRefName: `fix/${prefix}-49_` } },
        { number: 50, more: { headRefName: `fix/_${prefix}-50_` } },
      ],
    ],
    [
      "title",
      [
        { number: 51, more: { title: `_${prefix}-51` } },
        { number: 52, more: { title: `fix_${prefix}-52 details` } },
        { number: 53, more: { title: `${prefix}-53_details` } },
        { number: 54, more: { title: `_${prefix}-54_` } },
        { number: 55, more: { title: `fix_${prefix}-55_details` } },
      ],
    ],
  ] as const;

async function allowWorkRead(on: Adoption) {
  await on.hub.admin.allowViewer({
    ...terms,
    repositories: [REPO],
    capabilities: ["work.read"],
  });
}

async function reasonOf(on: Adoption, workId = PULL_WORK) {
  await allowWorkRead(on);
  return shownReason(on, workId);
}

async function shownReason(on: Adoption, workId = PULL_WORK) {
  const { status, payload } = await ask(
    on.hub,
    "feed",
    "/feed/work/show",
    asAlice,
    frame("work.show", { workId }),
  );
  expect(status).toBe(200);
  return (payload as unknown as WorkShowReply["payload"]).row.reason;
}

test("a merge that names an unread issue waits for it and is followed up for that issue", async () => {
  await using on = await openLinear();
  await on.look();
  // Linear does not show the issue yet.
  on.reads.answer("JigLinearIssueNumber", () => numbered());
  const more = { ...botMerge(on.at(60)), ...NAMED, updatedAt: on.at(60) };
  listsMerge(on, more);
  on.scratch.advance(300_000);
  await on.look();
  expect(on.isTaken()).toBe(false);
  expect(on.followups()).toEqual([]);

  // A delivery or a listing reads it, with a hold on it.
  on.reads.answer("JigLinearIssue", () =>
    linearAnswer(linearIssue({ labels: list([{ name: "jig:hold" }]) })),
  );
  expect(await on.reads.refresher.refresh(TARGET)).toEqual(REFRESHED);
  on.scratch.advance(300_000);
  await on.look();
  expect(issueOf(on)).toBe(ISSUE);
  expect(on.followups()).toEqual([]);
  on.scratch.advance(1_000);
  on.reads.answer("JigLinearIssue", () => linearAnswer(linearIssue()));
  expect(await on.reads.refresher.refresh(TARGET)).toEqual(REFRESHED);
  expect(on.followups()).toEqual([PULL_WORK]);
});

test("the Hub reads the named issue itself before it adopts the merge", async () => {
  await using on = await openLinear();
  await on.look();
  on.reads.answer("JigLinearIssueNumber", ({ variables }) =>
    variables.number === 42 ? numbered("issue-42") : numbered(),
  );
  on.reads.answer("JigLinearIssue", () => linearAnswer(linearIssue()));
  await on.sees({
    more: { ...botMerge(on.at(1)), headRefName: "eng-42-do-it" },
  });
  expect(issueOf(on)).toBe(ISSUE);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(await reasonOf(on)).not.toContain("waits for ENG-42");
});

test("text that only looks like a key does not stop a merge", async () => {
  await using on = await openLinear();
  await on.look();
  on.reads.answer("JigLinearIssueNumber", () => numbered("issue-8"));
  await on.sees({
    more: { ...botMerge(on.at(1)), title: "Read UTF-8 and SHA-256" },
  });
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(issueOf(on)).toBe(PULL_WORK.replace("pull:", "issue:"));
  // The first answer says the team's key, so the other text needs none.
  expect(asked(on, "JigLinearIssueNumber")).toBe(1);
  expect(asked(on, "JigLinearIssue")).toBe(0);
});

test("a repository without a Linear team asks nothing about such text", async () => {
  await using on = await openAdoption();
  await on.look();
  await on.sees({ more: { ...botMerge(on.at(1)), ...NAMED } });
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(asked(on, "JigLinearIssueNumber")).toBe(0);
});

test.each([
  ["another repository's tracker", String(FOREIGN_REPO_ID), 0],
  ["a tracker that has ruled out the prefix", String(REPO_ID), 1],
] as const)(
  "Work does not guess an issue key from %s",
  async (_name, repo, reads) => {
    await using on = await openLinear(repo);
    await on.look();
    on.reads.answer("JigLinearIssueNumber", () => numbered());
    await on.sees({
      more: {
        ...botMerge(on.at(1)),
        title: "Read UTF-8",
        closingIssuesReferences: list([
          { number: 10, repository: { databaseId: REPO_ID } },
          { number: 11, repository: { databaseId: REPO_ID } },
        ]),
      },
    });
    expect(on.isTaken()).toBe(false);
    expect(asked(on, "JigLinearIssueNumber")).toBe(reads);
    expect(await reasonOf(on)).not.toContain("UTF-8");
  },
);

test("Work shows a real unread key once the tracker names its prefix", async () => {
  await using on = await openLinear();
  await on.look();
  on.reads.answer("JigLinearIssueNumber", () => numbered());
  await on.sees({
    more: { ...botMerge(on.at(1)), title: "Read UTF-8 (ENG-42)" },
  });
  expect(on.isTaken()).toBe(false);
  expect(await reasonOf(on)).toContain("Its follow-up waits for ENG-42");
});

test("connected Work refreshes its reason when only the tracker key changes", async () => {
  await using on = await openLinear();
  await on.look();
  on.reads.answer("JigLinearIssueNumber", () => success({ team: null }));
  await on.sees({
    more: { ...botMerge(on.at(1)), title: "Read UTF-8 (ENG-42)" },
  });
  await allowWorkRead(on);
  const before = await ask(
    on.hub,
    "feed",
    "/feed/snapshot",
    asAlice,
    frame("viewer.snapshot", { views: ["work"] }),
  );
  expect(before.status).toBe(200);
  const { cursor } =
    before.payload as unknown as ViewerSnapshotReply["payload"];
  expect(await shownReason(on)).toContain(
    "If that is an issue of this repository",
  );

  const serial = on.store().feedPosition(on.scratch.clock.now()).serial;
  on.reads.answer("JigLinearIssueNumber", () => numbered());
  on.scratch.advance(660_000);
  await on.look();
  expect(on.isTaken()).toBe(false);
  expect(asked(on, "JigLinearIssue")).toBe(0);
  expect(on.store().feedPosition(on.scratch.clock.now()).serial).toBe(serial);

  const { status, payload } = await ask(
    on.hub,
    "feed",
    "/feed/changes",
    asAlice,
    frame("viewer.changes", { cursor }),
  );
  expect(status).toBe(200);
  expect(await shownReason(on)).toContain("Its follow-up waits for ENG-42");
  expect(payload as unknown as ViewerBatchReply["payload"]).toMatchObject({
    reset: true,
    cursor: null,
  });
});

test("a merge that waits is shown to a person and costs few reads", async () => {
  await using on = await openLinear();
  await on.look();
  // The Hub knows the team by another of its issues.
  on.reads.answer("JigLinearIssue", () =>
    linearAnswer(linearIssue({ identifier: "ENG-41" })),
  );
  expect(await on.reads.refresher.refresh(TARGET)).toEqual(REFRESHED);
  on.reads.answer("JigLinearIssueNumber", () => numbered());
  listsMerge(on, { ...botMerge(on.at(60)), ...NAMED, updatedAt: on.at(60) });
  on.scratch.advance(300_000);
  await on.look();
  expect(await reasonOf(on)).toContain(
    "Its follow-up waits for ENG-42, which Jig has not read as an issue of this repository.",
  );
  const pulls = asked(on, "JigPull");
  // Five hours of listings, one every five minutes.
  for (let poll = 0; poll < 60; poll += 1) {
    on.scratch.advance(300_000);
    await on.look();
  }
  expect(asked(on, "JigMergedPulls")).toBeGreaterThan(55);
  expect(asked(on, "JigPull")).toBe(pulls);
  expect(asked(on, "JigLinearIssueNumber")).toBe(5);
  expect(on.isTaken()).toBe(false);
  expect(on.told).toEqual([`${PULL_WORK} issue-unread`]);
});

test("a merge waits while Linear gives no whole answer", async () => {
  await using on = await openLinear();
  await on.look();
  on.reads.answer("JigLinearIssueNumber", () => success({ team: null }));
  listsMerge(on, { ...botMerge(on.at(60)), ...NAMED, updatedAt: on.at(60) });
  on.scratch.advance(300_000);
  await on.look();
  expect(on.isTaken()).toBe(false);
  // Work cannot tell yet whether the text is a key at all.
  expect(await reasonOf(on)).toContain(
    "It names ENG-42, which Jig has not read. If that is an issue of this repository, its follow-up waits for it.",
  );
  on.reads.answer("JigLinearIssueNumber", () => numbered("issue-42"));
  on.reads.answer("JigLinearIssue", () => linearAnswer(linearIssue()));
  for (let poll = 0; poll < 3; poll += 1) {
    on.scratch.advance(300_000);
    await on.look();
  }
  expect(issueOf(on)).toBe(ISSUE);
});

test("an issue that belongs to another repository leaves the merge waiting", async () => {
  await using on = await openLinear();
  await on.look();
  on.reads.answer("JigLinearIssueNumber", () => numbered("issue-42"));
  // The team also serves this repository, but the issue's labels send it away.
  on.routesTo("2002");
  on.reads.answer("JigLinearIssue", () => linearAnswer(linearIssue()));
  await on.sees({ more: { ...botMerge(on.at(1)), ...NAMED } });
  expect(on.isTaken()).toBe(false);
  expect(on.followups()).toEqual([]);
});

test("a merge that names a read and an unread issue waits", async () => {
  await using on = await openLinear();
  await on.look();
  on.reads.answer("JigLinearIssue", () => linearAnswer(linearIssue()));
  expect(await on.reads.refresher.refresh(TARGET)).toEqual(REFRESHED);
  on.reads.answer("JigLinearIssueNumber", () => numbered());
  const more = { ...botMerge(on.at(1)), title: "Do it (ENG-42, ENG-43)" };
  on.reads.answer("JigPull", () => pullAnswer(more));
  show(on.reads, { more });
  await on.sees({ more });
  expect(on.isTaken()).toBe(false);
  expect(on.told).toEqual([`${PULL_WORK} issue-unread`]);
});

test("a team that got another key in Linear is noticed at the next merge", async () => {
  await using on = await openLinear();
  await on.look();
  on.reads.answer("JigLinearIssueNumber", () => numbered());
  await on.sees({ more: { ...botMerge(on.at(1)), title: "Read UTF-8" } });
  expect(on.followups()).toEqual([PULL_WORK]);

  on.reads.answer("JigLinearIssueNumber", () => numberedAs("NEW"));
  const number = 8;
  const next = {
    ...botMerge(on.at(400)),
    number,
    title: "Do it (NEW-42)",
    updatedAt: on.at(400),
  };
  listsMerge(on, next);
  on.scratch.advance(600_000);
  await on.look();
  expect(asked(on, "JigLinearIssueNumber")).toBe(2);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.told).toEqual([
    `${PULL_WORK} taken`,
    `${PULL_WORK.replace(/\d+$/, String(number))} issue-unread`,
  ]);
});

test("reads that fail are spaced out as well", async () => {
  await using on = await openLinear();
  await on.look();
  on.reads.answer("JigLinearIssueNumber", () => success({ team: null }));
  listsMerge(on, { ...botMerge(on.at(60)), ...NAMED, updatedAt: on.at(60) });
  // Five hours of listings, one every five minutes.
  for (let poll = 0; poll <= 60; poll += 1) {
    on.scratch.advance(300_000);
    await on.look();
  }
  expect(asked(on, "JigLinearIssueNumber")).toBe(5);
});

test("Work no longer says that a merge waits after the seven days", async () => {
  await using on = await openLinear();
  await on.look();
  on.reads.answer("JigLinearIssue", () =>
    linearAnswer(linearIssue({ identifier: "ENG-41" })),
  );
  expect(await on.reads.refresher.refresh(TARGET)).toEqual(REFRESHED);
  on.reads.answer("JigLinearIssueNumber", () => numbered());
  await on.sees({ more: { ...botMerge(on.at(1)), ...NAMED } });
  expect(await reasonOf(on)).toContain("Its follow-up waits for ENG-42");
  on.scratch.advance(7 * 86_400_000 + 60_000);
  expect(await reasonOf(on)).not.toContain("ENG-42");
});

for (const [place, cases] of underscoreCaseGroups("ENG")) {
  test(`with GitHub and Linear only, underscores around keys in ${place} still find held Linear issues`, async () => {
    await using on = await openLinear();
    await on.look();
    on.reads.answer("JigLinearIssueNumber", ({ variables }) => {
      const number = Number(variables.number);
      return cases.some((one) => one.number === number)
        ? numbered(`issue-${number}`)
        : numbered();
    });
    on.reads.answer("JigLinearIssue", ({ variables }) => {
      const id = String(variables.issue);
      const number = id.replace(/^issue-/, "");
      return linearAnswer(
        linearIssue({
          id,
          identifier: `ENG-${number}`,
          url: `https://tracker.example/issue/ENG-${number}`,
          labels: list([{ name: "jig:hold" }]),
        }),
      );
    });

    for (const [index, { number, more }] of cases.entries()) {
      const pr = 7 + index;
      await seesPull(on, pr, { ...botMerge(on.at(1)), ...more });
      const workId = workIdOf(pr);
      expect({
        workId,
        more,
        issue: issueOf(on, workId),
        followups: on.followups(),
      }).toEqual({
        workId,
        more,
        issue: `issue:${WORKSPACE}:${TEAM}:issue-${number}`,
        followups: [],
      });
    }
  });
}

test("with GitHub and Linear only, an unread issue named with underscores waits under its real key", async () => {
  await using on = await openLinear();
  await on.look();
  on.reads.answer("JigLinearIssueNumber", () => numbered());
  await seesPull(on, 7, {
    ...botMerge(on.at(1)),
    headRefName: "fix_ENG-42-details",
  });
  await seesPull(on, 8, { ...botMerge(on.at(1)), title: "_ENG-43_" });
  expect(issueOf(on, workIdOf(7))).toBeUndefined();
  expect(issueOf(on, workIdOf(8))).toBeUndefined();
  expect(await reasonOf(on, workIdOf(7))).toContain("ENG-42");
  expect(await reasonOf(on, workIdOf(7))).not.toContain("FIX_ENG-42");
  expect(await reasonOf(on, workIdOf(8))).toContain("ENG-43");
});

test("with GitHub only, underscores around keys ask no tracker and keep GitHub adoption unchanged", async () => {
  await using on = await openAdoption();
  await on.look();
  on.reads.answer("JigIssue", () =>
    issueAnswer({ labels: list([{ name: "jig:hold" }]) }),
  );
  const closesHeld = list([
    { number: 12, repository: { databaseId: REPO_ID } },
  ]);
  const plainCases = [
    { headRefName: "fix_ENG-42-details" },
    { headRefName: "_ENG-43_" },
    { headRefName: "ENG-44_details" },
    { title: "fix_ENG-45_details" },
  ];
  const expectedFollowups: string[] = [];
  for (const [index, more] of plainCases.entries()) {
    const pr = 7 + index;
    const workId = workIdOf(pr);
    await seesPull(on, pr, { ...botMerge(on.at(1)), ...more });
    expectedFollowups.push(workId);
    expect(issueOf(on, workId)).toBe(workId.replace("pull:", "issue:"));
  }
  const linkedPr = 7 + plainCases.length;
  const linkedWork = workIdOf(linkedPr);
  await seesPull(on, linkedPr, {
    ...botMerge(on.at(1)),
    headRefName: "fix_ENG-46_details",
    title: "_ENG-46_",
    closingIssuesReferences: closesHeld,
  });
  expect(issueOf(on, linkedWork)).toBe(
    PULL_WORK.replace(/^pull:/, "issue:").replace(/\d+$/, "12"),
  );
  expect(on.followups()).toEqual(expectedFollowups.toSorted());
  expect(asked(on, "JigLinearIssueNumber")).toBe(0);
});
