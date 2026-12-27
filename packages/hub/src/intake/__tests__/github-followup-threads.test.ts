// Scope: what the Hub tells of the comments in the threads of a merge.
import { expect, test } from "bun:test";
import {
  followupThreadsOf,
  threadsForOlderHost,
} from "../github-followup-threads.ts";

const MERGE = "a".repeat(40);
const AT = "2026-12-16T10:00:00Z";
const USER = { __typename: "User", login: "someone" };
const written = (author: object, pushes?: boolean, body = "Later.") => ({
  body,
  author,
  createdAt: AT,
  updatedAt: AT,
  ...(pushes === undefined
    ? {}
    : { pullRequestReview: { author, authorCanPushToRepository: pushes } }),
});
const threadsOf = (first: object, last?: object) => {
  const threads = followupThreadsOf(
    {
      merged: true,
      mergeCommit: { oid: MERGE },
      reviewThreads: {
        totalCount: 1,
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            id: "PRRT_1",
            isResolved: true,
            first: { totalCount: last ? 2 : 1, nodes: [first] },
            last: { nodes: [last ?? first] },
          },
        ],
      },
    },
    MERGE,
  );
  return typeof threads === "string" ? undefined : threads;
};

test("each comment says what GitHub vouches for about its author", () => {
  const app = { __typename: "Bot", login: "some-app" };
  for (const [comment, authorTrust] of [
    [written(USER, true), "writer"],
    [written(app, false), "app"],
    [written(USER, false), "outside"],
    [written(USER), "unknown"],
  ] as const)
    expect(threadsOf(comment)?.[0]?.comments).toMatchObject([{ authorTrust }]);
});

test("a comment holds its author's words alone", () => {
  const long = written(USER, true, "x".repeat(3_000));
  expect(threadsOf(written(USER, false, " \n"))?.[0]?.comments).toEqual([]);
  expect(threadsOf(written(USER, false, ""), long)?.[0]?.comments).toEqual([
    {
      author: "someone",
      body: "x".repeat(2_048),
      createdAtMs: Date.parse(AT),
      authorTrust: "writer",
      clipped: true,
    },
  ]);
});

test("a host of an older release sees in the text that it was cut", () => {
  const olderText = (body: string) =>
    threadsForOlderHost(threadsOf(written(USER, true, body)) ?? [])[0]
      ?.comments;
  const by = { author: "someone", createdAtMs: Date.parse(AT) };
  expect(olderText("x".repeat(3_000))).toEqual([
    { ...by, body: `${"x".repeat(2_032)} [text clipped]` },
  ]);
  expect(olderText("x".repeat(2_048))).toEqual([
    { ...by, body: "x".repeat(2_048) },
  ]);
  // The cut never leaves half a character.
  const [cut] = olderText(`x${"\u{1f600}".repeat(1_500)}`) ?? [];
  expect(cut?.body.isWellFormed()).toBe(true);
  expect(cut?.body.length).toBeLessThanOrEqual(2_048);
});

test("a complete answer for another merge leaves the threads out, while broken answers stay undefined", () => {
  const other = "f".repeat(40);
  const base = {
    merged: true,
    mergeCommit: { oid: other },
    reviewThreads: {
      totalCount: 0,
      pageInfo: { hasNextPage: false },
      nodes: [],
    },
  };
  expect(followupThreadsOf(base, MERGE)).toBe("left-out");
  expect(
    followupThreadsOf(
      {
        ...base,
        reviewThreads: {
          totalCount: 41,
          pageInfo: { hasNextPage: true },
          nodes: [],
        },
      },
      MERGE,
    ),
  ).toBe("left-out");
  for (const broken of [
    { ...base, mergeCommit: { oid: "not-a-sha" } },
    { ...base, mergeCommit: null },
    { ...base, merged: false },
    { ...base, reviewThreads: null },
    {
      ...base,
      reviewThreads: {
        totalCount: 1,
        pageInfo: { hasNextPage: false },
        nodes: [{ id: "PRRT_1" }],
      },
    },
    {
      ...base,
      reviewThreads: {
        totalCount: 1,
        pageInfo: { hasNextPage: false },
        nodes: [],
      },
    },
  ]) {
    expect(followupThreadsOf(broken, MERGE)).toBeUndefined();
  }
});
