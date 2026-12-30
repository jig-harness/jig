// Who raised a review thread, as a kind that a read of GitHub leads to, and what
// stands for the thread in the rows that the Hub keeps.
import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { reviewDigestOf } from "../../packages/hub/src/identity/context.ts";
import { namedReviewers } from "../../packages/hub/src/intake/github-readiness.ts";
import { reviewThreadsOf } from "../../packages/hub/src/intake/github-review-threads.ts";
import type { ReadThread } from "../../packages/hub/src/storage/index.ts";
import { policyBlob } from "../design/hub-storage-older-base-fixture.ts";
import { openOffers } from "./hub-offers-fixture.ts";
import {
  list,
  PULL,
  pullAnswer,
  pullData,
  REFRESHED,
} from "./hub-read-fixture.ts";

const node = (reviewActor: unknown, replies: readonly unknown[] = []) => ({
  id: "PRRT_1",
  isResolved: false,
  comments: {
    totalCount: 1 + replies.length,
    nodes: [reviewActor, ...replies].map((actor, n) => ({
      id: `comment-${n}`,
      createdAt: "2026-12-20T12:00:00Z",
      reviewActor: actor,
      pullRequestReview: {
        state: "COMMENTED",
        commit: { oid: "a".repeat(40) },
      },
    })),
  },
});
const raisedBy = (
  reviewers: readonly string[] | undefined,
  ...actors: [unknown, ...unknown[]]
) => {
  const [opener, ...replies] = actors;
  const threads = reviewThreadsOf(
    { threads: [node(opener, replies)], timeline: [], reviewers },
    1,
  );
  expect(threads).toHaveLength(1);
  return threads?.[0]?.raisedBy;
};
const user = (login: string) => ({ __typename: "User", login, databaseId: 7 });
const bot = (login: string) => ({ __typename: "Bot", login });

test("GitHub's kind of account and the repository's reviewers say who raised a thread", () => {
  // An app is one, whoever reads the configuration.
  for (const reviewers of [undefined, [], ["other"]])
    expect(raisedBy(reviewers, bot("review-app"))).toBe("automatic");
  // A person's account can be the reviewer's.
  expect(raisedBy(["ci-reviewer"], user("CI-Reviewer"))).toBe("automatic");
  expect(raisedBy(["ci-reviewer"], user("octocat"))).toBe("person");
  expect(raisedBy([], user("octocat"))).toBe("person");
  // Without the configuration nobody knows which.
  expect(raisedBy(undefined, user("octocat"))).toBeUndefined();
  // An account that is gone, and kinds that are neither.
  expect(raisedBy([], null)).toBeUndefined();
  for (const kind of ["Mannequin", "Organization", "EnterpriseUserAccount"])
    expect(raisedBy([], { __typename: kind, login: "some" })).toBeUndefined();
  expect(raisedBy([], { login: "some" })).toBeUndefined();
  // Whoever answers in it didn't raise it.
  expect(raisedBy([], user("octocat"), bot("review-app"))).toBe("person");
  expect(raisedBy([], bot("review-app"), user("octocat"))).toBe("automatic");
});

test("the reviewers are those that the configuration names, in every form of it", () => {
  const named = (text: string) => namedReviewers(policyBlob(text));
  // It has no such file, which names nobody.
  expect(namedReviewers(policyBlob(null))).toEqual([]);
  expect(named("ci: {}\n")).toEqual([]);
  expect(named("review:\n  bots: [CI-Reviewer, { login: Second }]\n")).toEqual([
    "ci-reviewer",
    "second",
  ]);
  // Also where an app reviews, or no check of a reviewer is named.
  expect(
    named("review:\n  reviewer_app: review-app\n  bots: [ci-reviewer]\n"),
  ).toEqual(["ci-reviewer"]);
  // What can't be read names nobody either way.
  for (const text of ["review: [", "review: 7\n", "review:\n  bots: 7\n", "7"])
    expect(named(text)).toBeUndefined();
  // One entry that can't be read could be anyone, so the others don't tell.
  for (const entry of ["{ name: second }", "7", '""', "[second]"])
    expect(named(`review:\n  bots: [ci-reviewer, ${entry}]\n`)).toBeUndefined();
  // A login of blanks is no account's, so the others still tell.
  const blank = named('review:\n  bots: [ci-reviewer, "  "]\n');
  expect(raisedBy(blank, user("CI-Reviewer"))).toBe("automatic");
  expect(raisedBy(blank, user("octocat"))).toBe("person");
  expect(named("review:\n  bots: []\n")).toEqual([]);
  for (const blob of [
    undefined,
    {},
    { ...policyBlob("{}"), isTruncated: true },
  ])
    expect(namedReviewers(blob)).toBeUndefined();
});

test("the digest of a thread or a version is this Hub's own, by repository", () => {
  const { privateKey: signingKey } = generateKeyPairSync("ed25519");
  const instance = { instanceId: "hub", generation: 1, manifestDigest: "m" };
  const digest = reviewDigestOf({ instance, signingKey });
  const [HERE, THERE] = ['repo:["forge","1"]', 'repo:["forge","2"]'];
  const own = digest("thread", HERE, "PRRT_1");
  expect(own).toMatch(/^[0-9a-f]{64}$/);
  // The same after a restore, which raises the generation, and after a move
  // that takes the configuration and the key along.
  expect(
    reviewDigestOf({
      instance: { ...instance, generation: 9, manifestDigest: "n" },
      signingKey,
    })("thread", HERE, "PRRT_1"),
  ).toBe(own);
  const others = [
    digest("thread", THERE, "PRRT_1"),
    digest("thread", 'repo:["other-forge","1"]', "PRRT_1"),
    // A version is never equal to a thread, whatever its text.
    digest("version", HERE, "PRRT_1"),
    digest("thread", HERE, "PRRT_2"),
    // A new instance with the old key, and a new key.
    reviewDigestOf({
      instance: { ...instance, instanceId: "next" },
      signingKey,
    })("thread", HERE, "PRRT_1"),
    reviewDigestOf({
      instance,
      signingKey: generateKeyPairSync("ed25519").privateKey,
    })("thread", HERE, "PRRT_1"),
  ];
  expect(new Set([own, ...others]).size).toBe(1 + others.length);
});

test("a read of a pull that the Hub drives says by its configuration who raised a thread", async () => {
  await using on = await openOffers();
  const { hub, reads, scratch } = on;
  expect((await hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  const record = hub.hub.recordTrustedRead.bind(hub.hub);
  const told: (readonly ReadThread[] | null | undefined)[] = [];
  hub.hub.recordTrustedRead = (commit) => {
    told.push(commit.reviewThreads);
    return record(commit);
  };
  const kinds = async (isDriven: boolean, text: string | null) => {
    hub.hub.tracksPullReadiness = () => isDriven;
    const shown = pullData({
      headRef: { target: { oid: "a".repeat(40), statusCheckRollup: null } },
      baseRef: {
        target: {
          oid: pullData().baseRefOid,
          file: text === null ? null : { object: policyBlob(text) },
        },
      },
      witnessComments: list([]),
      latestOpinionatedReviews: list([]),
      reviewThreads: {
        ...list(
          [user("octocat"), user("CI-Reviewer"), bot("review-app")].map(
            (actor, n) => ({ ...node(actor), id: `thread-${n}` }),
          ),
        ),
        totalCount: 3,
      },
    });
    for (const operation of ["JigPull", "JigPullReadiness"])
      reads.answer(operation, () => pullAnswer(shown));
    scratch.advance(60_000);
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    return told.at(-1)?.map((one) => one.raisedBy);
  };
  const NAMED = "review:\n  bots: [ci-reviewer]\n";
  expect(await kinds(true, NAMED)).toEqual([
    "person",
    "automatic",
    "automatic",
  ]);
  expect(await kinds(true, null)).toEqual(["person", "person", "automatic"]);
  expect(await kinds(true, "review: [")).toEqual([
    undefined,
    undefined,
    "automatic",
  ]);
  // Of a pull that it doesn't drive the Hub reads no configuration.
  expect(await kinds(false, NAMED)).toEqual([
    undefined,
    undefined,
    "automatic",
  ]);
});

test("a thread that isn't shown whole hides no other one from the kept comments", async () => {
  await using on = await openOffers();
  const { hub, reads } = on;
  expect((await hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  const record = hub.hub.recordTrustedRead.bind(hub.hub);
  const told: Parameters<typeof record>[0][] = [];
  hub.hub.recordTrustedRead = (commit) => {
    told.push(commit);
    return record(commit);
  };
  const one = { ...node(bot("review-app")), id: "thread-0" };
  const long = { ...node(user("octocat")), id: "thread-1" };
  long.comments.totalCount = 51;
  const shown = async (nodes: readonly unknown[], totalCount: number) => {
    reads.answer("JigPull", () =>
      pullAnswer({ reviewThreads: { ...list(nodes), totalCount } }),
    );
    on.scratch.advance(60_000);
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    const last = told.at(-1);
    return {
      whole: last?.reviewThreads?.map(({ threadId }) => threadId) ?? null,
      shown: last?.reviewThreadsShown?.map(({ threadId }) => threadId),
    };
  };
  // Whoever reads the review itself still learns that a part is missing.
  expect(await shown([one, long], 2)).toEqual({
    whole: null,
    shown: ["thread-0"],
  });
  expect(await shown([one], 2)).toEqual({ whole: null, shown: ["thread-0"] });
  // Two pages between which the list moved show a thread twice.
  expect(await shown([one, one], 2)).toEqual({
    whole: null,
    shown: ["thread-0"],
  });
  // Also when the count is that of the threads without the second one.
  expect(await shown([one, one], 1)).toEqual({
    whole: null,
    shown: ["thread-0"],
  });
  expect(await shown([one], 1)).toEqual({
    whole: ["thread-0"],
    shown: undefined,
  });
});
