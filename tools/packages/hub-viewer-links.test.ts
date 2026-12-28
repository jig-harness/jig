// Scope: the pull requests an issue's row names in the viewer feed when more of
// them are linked to it than the row carries.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
  WorkListReply,
  WorkShowReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  HIDDEN,
  ISSUE,
  keepIssue,
  keepPull,
  openWork,
  SECRETS,
  WIDGETS,
} from "./hub-work-fixture.ts";

/** How many linked pull requests a row carries at most. */
const CARRIED = 64;

test("Work replies only name a cross-repository parent with both grants and opt-in", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const both = { ...asAlice, "x-jig-viewer": "bob@example.com" };
  await hub.admin.allowViewer({
    ...terms,
    viewer: "front:bob@example.com",
    repositories: [WIDGETS.repoId, SECRETS.repoId],
  });
  const optIn = { "x-jig-work-parent-ref": "1" };
  const parentIssueRef = {
    trackerInstanceId: FORGE,
    namespace: SECRETS.repositoryId,
    issueId: "3",
    issueKey: "3",
  };
  const snapshot = async (headers: Record<string, string>) => {
    const reply = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      headers,
      frame("viewer.snapshot", { views: ["work"] }),
    );
    expect(reply.status).toBe(200);
    return reply.payload as unknown as ViewerSnapshotReply["payload"];
  };
  const before = await snapshot({ ...both, ...optIn });
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    issueKey: "12",
    parentIssueRef,
  });
  const shown = { ...both, ...optIn };
  const current = await snapshot(shown);
  expect(current.rows.find(({ workId }) => workId === ISSUE)).toHaveProperty(
    "parentIssueRef",
    parentIssueRef,
  );
  const batch = await ask(
    hub,
    "feed",
    "/feed/changes",
    shown,
    frame("viewer.changes", { cursor: before.cursor }),
  );
  expect(batch.status).toBe(200);
  const { updates } = batch.payload as unknown as ViewerBatchReply["payload"];
  expect(updates.find(({ workId }) => workId === ISSUE)).toHaveProperty(
    "parentIssueRef",
    parentIssueRef,
  );
  for (const [headers, expected] of [
    [shown, parentIssueRef],
    [both, undefined],
    [{ ...asAlice, ...optIn }, undefined],
  ] as const) {
    const listed = await ask(
      hub,
      "feed",
      "/feed/work/list",
      headers,
      frame("work.list", {}),
    );
    const detail = await ask(
      hub,
      "feed",
      "/feed/work/show",
      headers,
      frame("work.show", { workId: ISSUE }),
    );
    expect([listed.status, detail.status]).toEqual([200, 200]);
    const { items } = listed.payload as unknown as WorkListReply["payload"];
    const { row } = detail.payload as unknown as WorkShowReply["payload"];
    for (const child of [row, items.find(({ workId }) => workId === ISSUE)]) {
      expect(child?.workId).toBe(ISSUE);
      if (expected) expect(child).toHaveProperty("parentIssueRef", expected);
      else expect(child).not.toHaveProperty("parentIssueRef");
      expect(child).not.toHaveProperty("parentIssueId");
    }
  }
  const restricted = await snapshot({ ...asAlice, ...optIn });
  expect(restricted.rows.map(({ workId }) => workId)).not.toContain(HIDDEN);
  expect(JSON.stringify(restricted.rows)).not.toContain("A secret");
  expect(
    restricted.rows.find(({ workId }) => workId === ISSUE),
  ).not.toHaveProperty("parentIssueRef");
});

test("a row that cannot name every linked pull request names the open ones", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  await keepIssue(hub, ISSUE, now, { issueKey: "widgets-12" });
  const link = (prNumber: number, state: "open" | "closed", isDraft = false) =>
    keepPull(hub, now, undefined, {
      closes: [ISSUE],
      facts: { prNumber, state, isDraft },
    });
  for (let prNumber = 100; prNumber < 100 + CARRIED; prNumber += 1)
    await link(prNumber, "closed");
  await link(500, "open");
  await link(501, "open", true);

  const answer = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    asAlice,
    frame("viewer.snapshot", { views: ["work"] }),
  );
  expect(answer.status).toBe(200);
  const { rows } = answer.payload as unknown as ViewerSnapshotReply["payload"];
  const row = rows.find(({ workId }) => workId === ISSUE);
  assert(row?.linkedPulls, "the issue names no pull request");
  expect(row.linkedPulls).toHaveLength(CARRIED);
  expect(
    row.linkedPulls
      .filter(({ state }) => state !== "closed")
      .map(({ prNumber, state }) => [prNumber, state]),
  ).toEqual([
    [500, "open"],
    [501, "draft"],
  ]);
});
