/**
 * The hub's copy of an active pull request's review comments and each thread's
 * root comment (`world-review-comments.ts`, `world-facts.ts`, `world-reader.ts`,
 * `apply-deliveries.ts`, `change-kinds.ts`): an active pull request keeps each
 * review comment (`reviewComment:<id>`) when all fit under the fact cap beside
 * the rest, and its thread facts carry `rootCommentId`; replies and edits apply
 * from `pull_request_review_comment` webhooks without marking the pull, while
 * new root comments and deletions mark for reconciliation, and
 * `pull_request_review_thread` deliveries keep `rootCommentId`.
 */
import { afterEach, expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { isoFromMs } from "../../../shared/time.ts";
import { applyHandler } from "../apply-deliveries.ts";
import { movedKinds } from "../change-kinds.ts";
import type { OutboundRequest } from "../outbound.ts";
import { DIRECTORY_PARTITION, repositoryPartition } from "../partitions.ts";
import { runUnit, type UnitContext } from "../unit.ts";
import { APPLY_JOB } from "../webhooks.ts";
import { reviewCommentFact } from "../world-facts.ts";
import {
  readWorldTargets,
  takeDueRead,
  writeWorld,
} from "../world-operations.ts";
import { worldReader } from "../world-reader.ts";
import { type IntakeHarness, intakeHarness } from "./webhook-harness.ts";

const now = 1_800_000_000_000;
const at = isoFromMs(now);
const head = "a".repeat(40);
const partition = "repo:owner/project";
const REPO = repositoryPartition("acme/widgets");
const context: UnitContext = {
  unit: "test",
  signal: new AbortController().signal,
  deadlineAt: now + 30_000,
};

let harness: IntakeHarness | null = null;
afterEach(() => {
  harness?.close();
  harness = null;
});

function reviewComment(
  id: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    body: `comment ${id}`,
    user: { login: "alice" },
    author_association: "MEMBER",
    created_at: at,
    updated_at: at,
    html_url: `https://github.com/owner/project/pull/7#discussion_r${id}`,
    ...extra,
  };
}

function readPull(
  reviewComments: unknown[],
  active: boolean,
  threads: unknown[] = [
    {
      id: "PRRT_1",
      isResolved: false,
      comments: { nodes: [{ databaseId: 101 }] },
    },
  ],
) {
  const calls: OutboundRequest[] = [];
  const pull = {
    number: 7,
    updated_at: at,
    title: "Work",
    state: "open",
    draft: false,
    head: { sha: head },
    base: { ref: "main", sha: "b".repeat(40) },
    labels: active ? [{ name: "drive" }] : [],
  };
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          calls.push(request);
          if (request.path === "/graphql") {
            return ok({
              body: {
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: threads,
                    },
                    closingIssuesReferences: {
                      pageInfo: { hasNextPage: false },
                      nodes: [],
                    },
                  },
                },
              },
              status: 200,
              notModified: false,
            });
          }
          let body: unknown = [];
          if (request.path.endsWith("/pulls/7")) body = pull;
          if (request.path.includes("/labels?")) body = pull.labels;
          if (request.path.includes("/check-runs?")) body = { check_runs: [] };
          if (request.path.includes("/pulls/7/comments?"))
            body = reviewComments;
          return ok({ body, status: 200, notModified: false });
        },
      },
    },
    [],
  );
  return {
    calls,
    answer: reader.read(context, {
      partition,
      target: "pull:7",
      kind: "pull",
      active,
    }),
  };
}

test("reviewCommentFact keeps author, association, body, times, url and inReplyToId, or clears on delete", () => {
  expect(reviewCommentFact(reviewComment(101))).toEqual({
    fact: "reviewComment:101",
    value: {
      author: "alice",
      association: "MEMBER",
      body: "comment 101",
      createdAt: at,
      updatedAt: at,
      url: "https://github.com/owner/project/pull/7#discussion_r101",
      inReplyToId: null,
    },
    version: now,
  });
  expect(
    reviewCommentFact(reviewComment(102, { in_reply_to_id: 101 }))?.value,
  ).toMatchObject({ inReplyToId: 101 });
  expect(reviewCommentFact(reviewComment(101), now + 500)).toEqual({
    fact: "reviewComment:101",
    value: null,
    version: now + 500,
  });
  expect(
    reviewCommentFact(reviewComment(103, { in_reply_to_id: "bad" })),
  ).toBeNull();
  expect(reviewCommentFact({ id: 104, updated_at: at })).toBeNull();
});

test("reviewComment and reviewCommentsHeld facts map to the reviews change kind", () => {
  expect(movedKinds(["reviewComment:101"])).toEqual(["reviews"]);
  expect(movedKinds(["reviewCommentsHeld"])).toEqual(["reviews"]);
});

test("an active pull request keeps its thread root comment id and review comments", async () => {
  const { calls, answer } = readPull(
    [reviewComment(101), reviewComment(102, { in_reply_to_id: 101 })],
    true,
  );
  const read = await answer;
  expect(read.ok).toBe(true);
  if (!read.ok) return;
  const graphql = calls.find((call) => call.path === "/graphql");
  expect((graphql?.body as { query?: string } | undefined)?.query).toContain(
    "comments(first: 1)",
  );
  const [write] = read.value.writes;
  expect(write?.replaces).toContain("reviewComment:");
  expect(write?.facts).toContainEqual({
    fact: "thread:PRRT_1",
    value: { resolved: false, rootCommentId: 101 },
    version: now,
  });
  expect(write?.facts).toContainEqual({
    fact: "reviewCommentsHeld",
    value: true,
    version: now,
  });
  expect(write?.facts).toContainEqual({
    fact: "reviewComment:101",
    value: {
      author: "alice",
      association: "MEMBER",
      body: "comment 101",
      createdAt: at,
      updatedAt: at,
      url: "https://github.com/owner/project/pull/7#discussion_r101",
      inReplyToId: null,
    },
    version: now,
  });
  expect(write?.facts).toContainEqual({
    fact: "reviewComment:102",
    value: {
      author: "alice",
      association: "MEMBER",
      body: "comment 102",
      createdAt: at,
      updatedAt: at,
      url: "https://github.com/owner/project/pull/7#discussion_r102",
      inReplyToId: 101,
    },
    version: now,
  });
});

test("an inactive pull request sets reviewCommentsHeld false and replaces stale review comments", async () => {
  const { answer } = readPull([], false);
  const read = await answer;
  expect(read.ok).toBe(true);
  if (!read.ok) return;
  const [write] = read.value.writes;
  expect(write?.replaces).toContain("reviewComment:");
  expect(write?.facts).toContainEqual({
    fact: "reviewCommentsHeld",
    value: false,
    version: now,
  });
  expect(
    write?.facts.filter((fact) => fact.fact.startsWith("reviewComment:")),
  ).toEqual([]);
});

test("a merged pull request never fetches review comments even when active is true or the drive label remains", async () => {
  const calls: OutboundRequest[] = [];
  const mergedPull = {
    number: 7,
    updated_at: at,
    title: "Merged work",
    state: "closed",
    merged: true,
    merged_at: at,
    draft: false,
    head: { sha: head },
    base: { ref: "main", sha: "b".repeat(40) },
    labels: [{ name: "drive" }],
  };
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          calls.push(request);
          if (request.path === "/graphql") {
            return ok({
              body: {
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [],
                    },
                    closingIssuesReferences: {
                      pageInfo: { hasNextPage: false },
                      nodes: [],
                    },
                  },
                },
              },
              status: 200,
              notModified: false,
            });
          }
          let body: unknown = [];
          if (request.path.endsWith("/pulls/7")) body = mergedPull;
          if (request.path.includes("/labels?")) body = mergedPull.labels;
          if (request.path.includes("/check-runs?")) body = { check_runs: [] };
          return ok({ body, status: 200, notModified: false });
        },
      },
    },
    [],
  );
  const read = await reader.read(context, {
    partition,
    target: "pull:7",
    kind: "pull",
    active: true,
    held: null,
  });
  expect(read.ok).toBe(true);
  if (!read.ok) return;
  expect(calls.some((call) => call.path.includes("/pulls/7/comments"))).toBe(
    false,
  );
  const [write] = read.value.writes;
  expect(write?.facts).toContainEqual({
    fact: "reviewCommentsHeld",
    value: false,
    version: now,
  });
  expect(
    write?.facts.filter((fact) => fact.fact.startsWith("reviewComment:")),
  ).toEqual([]);
});

test("more review comments than the fact cap holds sets reviewCommentsHeld false and keeps the rest", async () => {
  const many = Array.from({ length: 500 }, (_, i) => reviewComment(i + 1));
  const { answer } = readPull(many, true);
  const read = await answer;
  expect(read.ok).toBe(true);
  if (!read.ok) return;
  const [write] = read.value.writes;
  expect(write?.replaces).toContain("reviewComment:");
  expect(write?.facts).toContainEqual({
    fact: "reviewCommentsHeld",
    value: false,
    version: now,
  });
  expect(write?.facts).toContainEqual({
    fact: "commentsHeld",
    value: true,
    version: now,
  });
  expect(
    write?.facts.filter((fact) => fact.fact.startsWith("reviewComment:")),
  ).toEqual([]);
});

test("an unreadable thread root comment id or review comment row fails the read as invalid", async () => {
  const badThread = await readPull([], true, [
    {
      id: "PRRT_bad",
      isResolved: false,
      comments: { nodes: [{ databaseId: "nope" }] },
    },
  ]).answer;
  expect(badThread.ok).toBe(false);
  if (!badThread.ok) expect(badThread.failure.code).toBe("invalid");

  const badComment = await readPull([{ id: 1, updated_at: at }], true).answer;
  expect(badComment.ok).toBe(false);
  if (!badComment.ok) expect(badComment.failure.code).toBe("invalid");
});

function apply(h: IntakeHarness) {
  const handler = applyHandler(h.ports, (_context, after) =>
    ok([DIRECTORY_PARTITION, REPO].filter((name) => name > after)),
  );
  return runUnit(h.ports, { name: "test-apply", timeoutMs: 30_000 }, (ctx) =>
    handler(ctx, { job: APPLY_JOB, dueAt: h.ports.clock.now() }),
  );
}

function readTarget(h: IntakeHarness) {
  return runUnit(h.ports, { name: "test-read", timeoutMs: 1000 }, (ctx) =>
    h.ports.storage.run(ctx, REPO, readWorldTargets, { targets: ["pull:7"] }),
  );
}

function dueRead(h: IntakeHarness) {
  return runUnit(h.ports, { name: "test-due", timeoutMs: 1000 }, (ctx) =>
    h.ports.storage.run(ctx, REPO, takeDueRead, { now: h.ports.clock.now() }),
  );
}

async function seedPull(
  h: IntakeHarness,
  facts: Array<{ fact: string; value: unknown; version: number }>,
) {
  const seeded = await runUnit(
    h.ports,
    { name: "test-seed", timeoutMs: 1000 },
    (ctx) =>
      h.ports.storage.run(ctx, REPO, writeWorld, {
        now: h.ports.clock.now(),
        read: { at: h.ports.clock.now(), swept: false },
        applied: [],
        writes: [{ target: "pull:7", kind: "pull", facts: facts as never }],
      }),
  );
  expect(seeded.ok).toBe(true);
}

test("pull_request_review_comment replies and edits apply directly when reviewCommentsHeld is true, while root comments and deletions mark the pull", async () => {
  const h = intakeHarness();
  harness = h;
  const { ports } = h;
  const t0 = ports.clock.now();
  await seedPull(h, [
    { fact: "reviewCommentsHeld", value: true, version: t0 },
    {
      fact: "thread:PRRT_1",
      value: { resolved: false, rootCommentId: 101 },
      version: t0,
    },
  ]);

  const send = (action: string, comment: Record<string, unknown>, id: string) =>
    h.github(
      {
        action,
        repository: { full_name: "acme/widgets" },
        pull_request: { number: 7 },
        comment,
      },
      id,
      { event: "pull_request_review_comment" },
    );

  ports.advance(1_000);
  await send(
    "created",
    reviewComment(102, {
      in_reply_to_id: 101,
      updated_at: isoFromMs(ports.clock.now()),
      created_at: isoFromMs(ports.clock.now()),
      body: "answer: proceed",
    }),
    "rc-reply",
  );
  expect(await apply(harness)).toEqual(ok(undefined));
  let target = await readTarget(harness);
  expect(
    target.ok && target.value[0]?.facts["reviewComment:102"]?.value,
  ).toEqual({
    author: "alice",
    association: "MEMBER",
    body: "answer: proceed",
    createdAt: isoFromMs(ports.clock.now()),
    updatedAt: isoFromMs(ports.clock.now()),
    url: "https://github.com/owner/project/pull/7#discussion_r102",
    inReplyToId: 101,
  });
  ports.advance(10_000);
  expect(await dueRead(harness)).toEqual(ok(null));

  ports.advance(1_000);
  await send(
    "edited",
    reviewComment(102, {
      in_reply_to_id: 101,
      updated_at: isoFromMs(ports.clock.now()),
      created_at: isoFromMs(t0 + 1_000),
      body: "answer: hold",
    }),
    "rc-edit",
  );
  expect(await apply(harness)).toEqual(ok(undefined));
  target = await readTarget(harness);
  expect(
    target.ok && target.value[0]?.facts["reviewComment:102"]?.value,
  ).toMatchObject({ body: "answer: hold" });
  ports.advance(10_000);
  expect(await dueRead(harness)).toEqual(ok(null));

  ports.advance(1_000);
  await send(
    "created",
    reviewComment(201, {
      // A held copy stores a new root despite an older source timestamp; the
      // pull is marked because the payload carries no thread node id.
      updated_at: isoFromMs(t0),
      created_at: isoFromMs(t0),
      body: "new root comment",
    }),
    "rc-root",
  );
  expect(await apply(harness)).toEqual(ok(undefined));
  target = await readTarget(harness);
  expect(
    target.ok && target.value[0]?.facts["reviewComment:201"]?.value,
  ).toMatchObject({ body: "new root comment", inReplyToId: null });
  ports.advance(10_000);
  expect(await dueRead(harness)).toEqual(
    ok({ target: "pull:7", kind: "pull" }),
  );

  ports.advance(1_000);
  await send(
    "deleted",
    reviewComment(102, {
      in_reply_to_id: 101,
      updated_at: isoFromMs(ports.clock.now()),
    }),
    "rc-del",
  );
  expect(await apply(harness)).toEqual(ok(undefined));
  target = await readTarget(harness);
  expect(
    target.ok && target.value[0]?.facts["reviewComment:102"]?.value,
  ).toBeNull();
  ports.advance(10_000);
  expect(await dueRead(harness)).toEqual(
    ok({ target: "pull:7", kind: "pull" }),
  );
});

test("an unheld review comment advances the invalidation past an overlapping snapshot", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const t0 = ports.clock.now();
  await seedPull(harness, [
    { fact: "reviewCommentsHeld", value: false, version: t0 },
  ]);
  ports.advance(1_000);
  await harness.github(
    {
      action: "created",
      repository: { full_name: "acme/widgets" },
      pull_request: { number: 7 },
      comment: reviewComment(102, {
        in_reply_to_id: 101,
        updated_at: isoFromMs(ports.clock.now()),
      }),
    },
    "rc-unheld",
    { event: "pull_request_review_comment" },
  );
  expect(await apply(harness)).toEqual(ok(undefined));
  let target = await readTarget(harness);
  expect(
    target.ok && target.value[0]?.facts["reviewComment:102"],
  ).toBeUndefined();
  expect(target.ok && target.value[0]?.facts.reviewCommentsHeld).toMatchObject({
    value: false,
    version: ports.clock.now() + 1,
  });

  const snapshot = await runUnit(
    ports,
    { name: "test-overlapping-snapshot", timeoutMs: 1000 },
    (ctx) =>
      ports.storage.run(ctx, REPO, writeWorld, {
        now: ports.clock.now(),
        read: { at: ports.clock.now(), swept: false },
        applied: [],
        writes: [
          {
            target: "pull:7",
            kind: "pull",
            facts: [
              {
                fact: "reviewCommentsHeld",
                value: true,
                // The snapshot started after the old invalidation but before
                // this delivery arrived.
                version: ports.clock.now(),
              },
            ],
          },
        ],
      }),
  );
  expect(snapshot.ok).toBe(true);
  target = await readTarget(harness);
  expect(target.ok && target.value[0]?.facts.reviewCommentsHeld).toMatchObject({
    value: false,
    version: ports.clock.now() + 1,
  });
  ports.advance(10_000);
  expect(await dueRead(harness)).toEqual(
    ok({ target: "pull:7", kind: "pull" }),
  );
});

test("a review-comment delivery without a kept fact invalidates a new pull", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  await harness.github(
    {
      action: "created",
      repository: { full_name: "acme/widgets" },
      pull_request: { number: 7 },
    },
    "rc-without-fact",
    { event: "pull_request_review_comment" },
  );
  expect(await apply(harness)).toEqual(ok(undefined));
  const target = await readTarget(harness);
  expect(target.ok && target.value[0]?.facts.reviewCommentsHeld).toMatchObject({
    value: false,
    version: ports.clock.now() + 1,
  });
  ports.advance(10_000);
  expect(await dueRead(harness)).toEqual(
    ok({ target: "pull:7", kind: "pull" }),
  );
});

test("a fact-cap invalidation wins a snapshot written in the same millisecond", async () => {
  harness = intakeHarness();
  const facts = [
    { fact: "reviewCommentsHeld", value: true, version: now },
    ...Array.from({ length: 499 }, (_, id) => ({
      fact: `reviewComment:${id + 1}`,
      value: {},
      version: now,
    })),
  ];
  await seedPull(harness, facts);
  await harness.github(
    {
      action: "created",
      repository: { full_name: "acme/widgets" },
      pull_request: { number: 7 },
      comment: reviewComment(501, { in_reply_to_id: 101 }),
    },
    "rc-at-cap",
    { event: "pull_request_review_comment" },
  );
  expect(await apply(harness)).toEqual(ok(undefined));
  const target = await readTarget(harness);
  expect(target.ok && target.value[0]?.facts.reviewCommentsHeld).toMatchObject({
    value: false,
    version: now + 1,
  });
});

test("pull_request_review_thread preserves existing rootCommentId and extracts one when payload includes comments", async () => {
  harness = intakeHarness();
  const { ports } = harness;
  const t0 = ports.clock.now();
  await seedPull(harness, [
    {
      fact: "thread:PRRT_1",
      value: { resolved: false, rootCommentId: 101 },
      version: t0,
    },
  ]);

  ports.advance(1_000);
  await harness.github(
    {
      action: "resolved",
      repository: { full_name: "acme/widgets" },
      pull_request: { number: 7 },
      thread: {
        node_id: "PRRT_1",
        updated_at: isoFromMs(ports.clock.now()),
      },
    },
    "rt-1",
    { event: "pull_request_review_thread" },
  );
  expect(await apply(harness)).toEqual(ok(undefined));
  let target = await readTarget(harness);
  expect(target.ok && target.value[0]?.facts["thread:PRRT_1"]?.value).toEqual({
    resolved: true,
    rootCommentId: 101,
  });

  ports.advance(1_000);
  await harness.github(
    {
      action: "unresolved",
      repository: { full_name: "acme/widgets" },
      pull_request: { number: 7 },
      thread: {
        node_id: "PRRT_2",
        updated_at: isoFromMs(ports.clock.now()),
        comments: [{ id: 205 }, { id: 206 }],
      },
    },
    "rt-2",
    { event: "pull_request_review_thread" },
  );
  expect(await apply(harness)).toEqual(ok(undefined));
  target = await readTarget(harness);
  expect(target.ok && target.value[0]?.facts["thread:PRRT_2"]?.value).toEqual({
    resolved: false,
    rootCommentId: 205,
  });
});
