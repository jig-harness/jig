// Scope: a follow-up whose agent asks a person, on its host: the order holds
// what the Hub's offer says of questions and nothing else, and the question is
// kept before anything else is done (docs/adr/ADR-0036).
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import type { Offer } from "../../packages/dispatcher/src/host/slot.ts";
import { openPullWorld, REPO, ROUND } from "./hub-hold-rounds-fixture.ts";
import { questionOf } from "./hub-question-fixture.ts";
import { list } from "./hub-read-fixture.ts";

const ANSWER = {
  question: questionOf(),
  questionDigest: `sha256:${"a".repeat(64)}`,
  decidedBy: "person",
  withinOrder: true,
  option: "B",
  note: "Close it.",
  answeredAtMs: 1_765_900_000_000,
} as const;

/** Carry out one follow-up whose agent asks, from an offer with `more`. */
async function followedUp(more: Pick<Offer, "mayAsk" | "answers">) {
  await using world = await openPullWorld({ asks: questionOf() });
  await world.readIssueOnHub([]);
  await world.readPull({
    state: "MERGED",
    mergeCommit: { oid: world.repo.mergeSha },
    labels: list([]),
  });
  expect(
    await world.store.offerFollowup({ workId: ROUND, ...world.hostTerm() }),
  ).toMatchObject({ ok: true });
  const mergedAt = "2026-12-16T10:00:00Z";
  world.gh.set({
    rest: {
      "pulls/7": {
        merged: true,
        merge_commit_sha: world.repo.mergeSha,
        merged_at: mergedAt,
        title: "Merged PR",
        body: "Closes #12",
        labels: [],
        head: { ref: "jig/issue-12-1", sha: world.repo.headSha },
        base: { sha: world.repo.baseSha },
      },
      "issues/12": {
        number: 12,
        state: "closed",
        title: "Sample issue",
        body: "Body",
        comments: 0,
        repository_url: `https://api.github.com/repos/${REPO}`,
        labels: [],
      },
      "issues/12/comments?per_page=50&page=1": [],
      [`issues?state=all&sort=created&direction=desc&per_page=100&since=${mergedAt}`]:
        [],
    },
  });
  const offer = await world.nextOffer();
  const taken = await world.attempts.take({ ...offer, ...more });
  assert(typeof taken === "object" && "ended" in taken);
  await taken.ended;
  const orders = readFileSync(world.harness.answersFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { kind: string; payload: object })
    .filter(({ kind }) => kind === "followup.execute");
  expect(orders).toHaveLength(1);
  return { order: orders[0]?.payload, asked: world.asked };
}

test("a follow-up's order holds the answers of the offer, and its question is kept", async () => {
  const more = { mayAsk: true, answers: [ANSWER] } as const;
  const { order, asked } = await followedUp({ ...more, answers: [ANSWER] });
  expect(order).toMatchObject(more);
  expect(asked).toEqual([questionOf()]);
}, 60_000);

test("a question that the offer did not allow is not taken", async () => {
  const { order, asked } = await followedUp({});
  expect(order).not.toHaveProperty("mayAsk");
  expect(order).not.toHaveProperty("answers");
  expect(asked).toEqual([]);
}, 60_000);
