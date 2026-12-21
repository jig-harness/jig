// Scope: the pull requests an issue's row names in the viewer feed when more of
// them are linked to it than the row carries.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type { ViewerSnapshotReply } from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame } from "./hub-viewer-requests.ts";
import { ISSUE, keepIssue, keepPull, openWork } from "./hub-work-fixture.ts";

/** How many linked pull requests a row carries at most. */
const CARRIED = 64;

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
