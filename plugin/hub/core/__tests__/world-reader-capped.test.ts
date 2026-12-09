/**
 * hub: a pull request read that passes the per-target fact cap keeps the
 * pull request's header in the same write as its `pullReadIncomplete`
 * reason, so every fact the dispatcher's merged listing reads of a merge
 * (link, title, head branch and commit, creation and merge times, merge
 * commit, labels and description) is confirmed by the read that recorded
 * the hold, and nothing past the header is written.
 */
import { expect, test } from "bun:test";
import { PULL_READ_INCOMPLETE } from "../world-operations.ts";
import { mergedPull, readCappedPull } from "./capped-pull-fixture.ts";

const now = 1_800_000_000_000;
const merged = mergedPull(now);

test("a merged pull request past the fact cap keeps every fact the merged listing reads beside its hold, and nothing past its header", async () => {
  const answer = await readCappedPull(now);
  expect(answer.ok).toBe(true);
  if (!answer.ok) return;
  expect(answer.value.writes).toHaveLength(1);
  const [write] = answer.value.writes;
  const facts = new Map(write?.facts.map((one) => [one.fact, one.value]));
  expect(facts.get(PULL_READ_INCOMPLETE)).toBe(
    "the hub's pull request read exceeded its fact cap",
  );
  expect(Object.fromEntries(facts)).toMatchObject({
    url: merged.html_url,
    title: "Work",
    headRef: "feature/7",
    head: merged.head.sha,
    created: merged.created_at,
    merged: true,
    mergedAt: merged.merged_at,
    mergeCommit: "b".repeat(40),
    labels: ["area:dispatch", "drive"],
    body: "Closes #3",
  });
  // One write carries the header and the hold, so one read confirms both:
  // no status, review, thread, comment or activity fact may ride along.
  expect([...facts.keys()].sort()).toEqual(
    [
      "author",
      "baseHead",
      "baseRef",
      "body",
      "created",
      "draft",
      "head",
      "headRef",
      "headRepo",
      "labels",
      "mergeCommit",
      "merged",
      "mergedAt",
      "pullReadIncomplete",
      "state",
      "title",
      "updatedAt",
      "url",
    ].sort(),
  );
  expect(write?.replaces).toBeUndefined();
  expect(write?.open).toMatchObject({ value: false });
});
