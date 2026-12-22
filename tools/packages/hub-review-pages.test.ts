// Scope: how a review becomes the rounds of a pull request, from GitHub's answer
// to what a viewer is told: whole and partial reads, comments that go away, a
// moved head, two reads at once, a restart, a narrowed grant, and pull requests
// that the Hub only reads once their rounds are over.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mergeReadFingerprint } from "../../packages/protocol/src/merge-readiness.ts";
import {
  ROUND_READS_HEADER,
  WORK_ROUNDS_PATH,
  type WorkRoundsReply,
} from "../../packages/protocol/src/work-rounds.ts";
import { readReadiness } from "../../packages/hub/src/intake/github-readiness.ts";
import {
  createReviewFill,
  REVIEW_FILL_MS,
  REVIEW_FILL_READS,
} from "../../packages/hub/src/intake/review-fill.ts";
import { unread } from "../../packages/hub/src/intake/read.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { openOffers, REPO } from "./hub-offers-fixture.ts";
import {
  list,
  PULL,
  pullAnswer,
  pullData,
  REFRESHED,
  refused,
} from "./hub-read-fixture.ts";
import { INSTANCE_ID } from "./hub-server-data.ts";
import { asAlice, ask, DAY, frame, terms } from "./hub-viewer-requests.ts";

const MINUTE = 60_000;
const A = "a".repeat(40);
const B = "b".repeat(40);
const REVIEWER = "reviewer";
const AUTHOR = "author";
const WORK = `pull:${FORGE}:${REPO_ID}:7`;

const iso = (ms: number) =>
  Temporal.Instant.fromEpochMilliseconds(ms).toString();

interface Said {
  readonly id: string;
  readonly by: string;
  readonly at: number;
  readonly editedAt?: number;
}
interface Thread {
  readonly id: string;
  readonly resolved?: boolean;
  readonly comments: readonly Said[];
  /** How many comments GitHub counts, when it shows fewer. */
  readonly total?: number;
}

const threadNode = ({ id, resolved = false, comments, total }: Thread) => ({
  id,
  isResolved: resolved,
  comments: {
    totalCount: total ?? comments.length,
    nodes: comments.map(({ id: commentId, by, at, editedAt }) => ({
      id: commentId,
      createdAt: iso(at),
      updatedAt: iso(editedAt ?? at),
      authorAssociation: "MEMBER",
      author: { __typename: "User" },
      reviewActor: { __typename: "User", login: by, databaseId: 9 },
    })),
  },
});

const page = (threads: readonly Thread[], next?: string) => ({
  ...list(threads.map(threadNode), next),
  totalCount: threads.length,
});

type Kind = "a person's" | "taken over" | "opened by the Hub";

async function openReviews(kind: Kind = "a person's") {
  const on = await openOffers(
    kind === "taken over" ? { takeOverAuthors: [AUTHOR] } : {},
  );
  const { hub, reads, scratch } = on;
  expect((await hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  // The Hub knows its own pull requests by the effect that opened them.
  if (kind === "opened by the Hub") hub.hub.tracksPullReadiness = () => true;
  const allow = (repositories: readonly string[]) =>
    hub.admin.allowViewer({
      ...terms,
      capabilities: ["work.read"],
      repositories: [...repositories],
    });
  await allow([REPO]);
  let shown = pullData();
  for (const operation of ["JigPull", "JigPullReadiness"])
    reads.answer(operation, () => pullAnswer(shown));

  /** What GitHub shows from now on. */
  function show(head: string, threads: readonly Thread[], more: object = {}) {
    shown = pullData({
      author: { __typename: "User", login: AUTHOR, databaseId: 8 },
      updatedAt: iso(scratch.clock.now()),
      headRefOid: head,
      mergeable: "MERGEABLE",
      headRef: { target: { oid: head, statusCheckRollup: null } },
      baseRef: { target: { oid: pullData().baseRefOid, file: null } },
      witnessComments: list([]),
      latestOpinionatedReviews: list([]),
      reviewThreads: page(threads),
      ...more,
    });
  }
  const read = async () =>
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  const rounds = (headers: Record<string, string> = {}) =>
    ask(
      hub,
      "feed",
      WORK_ROUNDS_PATH,
      { ...asAlice, ...headers },
      frame("work.rounds", { workId: WORK }),
    );
  return {
    ...on,
    allow,
    show,
    read,
    rounds,
    now: scratch.clock.now,
    /** Let a minute pass, then show the pull request and read it. */
    async at(head: string, threads: readonly Thread[], more?: object) {
      scratch.advance(MINUTE);
      show(head, threads, more);
      await read();
    },
    /** [new comments, open threads] of each round, as a viewer is told. */
    async bars() {
      const { status, payload } = await rounds();
      expect(status).toBe(200);
      const told = payload as unknown as WorkRoundsReply["payload"];
      const said = (count: (typeof told.rounds)[number]["newComments"]) =>
        count.kind === "measured" ? count.count : count.kind;
      return told.rounds.map((round) => [
        said(round.newComments),
        said(round.openThreads),
      ]);
    },
    /** How many rows of a source the Hub's own database holds. */
    kept(source: string) {
      using db = new Database(
        join(scratch.directory, `${INSTANCE_ID}.sqlite`),
        { readonly: true },
      );
      return db.query("SELECT 1 FROM observation WHERE source=?").all(source)
        .length;
    },
  };
}
type Reviews = Awaited<ReturnType<typeof openReviews>>;

const thread = (
  id: string,
  at: number,
  more: Partial<Omit<Thread, "id">> = {},
): Thread => ({
  id,
  comments: [{ id: `${id}-1`, by: REVIEWER, at }],
  ...more,
});

describe("a review is recorded with the read that shows it", () => {
  for (const kind of ["a person's", "taken over", "opened by the Hub"] as const)
    test(`${kind} pull request`, async () => {
      await using on = await openReviews(kind);
      await on.at(A, []);
      expect(await on.bars()).toEqual([[0, 0]]);
      // A review with three comments, which the author answers and repairs.
      const first = on.now() + 1_000;
      const review = ["one", "two", "three"].map((id) => thread(id, first));
      await on.at(A, review);
      expect(await on.bars()).toEqual([[3, 3]]);
      await on.at(B, review);
      const answered = review.map(({ id, comments }) => ({
        id,
        resolved: true,
        comments: [
          ...comments,
          { id: `${id}-2`, by: AUTHOR, at: on.now() + 1_000 },
        ],
      }));
      await on.at(B, answered);
      expect(await on.bars()).toEqual([
        [3, 3],
        [0, 0],
      ]);
      await on.at(B, [...answered, thread("four", on.now() + 1_000)]);
      expect(await on.bars()).toEqual([
        [3, 3],
        [1, 1],
      ]);
      const asked = on.reads.requests
        .map(({ operation }) => operation)
        // The reads of who else drives a pull request that was taken over.
        .filter((operation) => operation !== "JigPullComments");
      // Five reads of the pull request, and none for its review.
      expect(asked).toHaveLength(5);
      expect(asked.at(-1)).toBe(
        kind === "a person's" ? "JigPull" : "JigPullReadiness",
      );
    });
});

test("an unchanged review is kept once, however often it is read", async () => {
  await using on = await openReviews();
  const review = [thread("one", on.now() + 1_000)];
  for (let pass = 0; pass < 4; pass += 1) await on.at(A, review);
  expect(on.kept("forge-review-page")).toBe(1);
  expect(on.kept("forge-thread")).toBe(1);
});

describe("a read that misses a part leaves the round unread", () => {
  const cases: readonly [string, (at: number) => object][] = [
    [
      "a thread longer than one page",
      (at) => ({ reviewThreads: page([thread("one", at, { total: 51 })]) }),
    ],
    [
      "a thread the count names and the list does not",
      (at) => ({
        reviewThreads: { ...page([thread("one", at)]), totalCount: 2 },
      }),
    ],
    [
      "a comment without its time",
      (at) => {
        const node = threadNode(thread("one", at));
        const [comment] = node.comments.nodes;
        const nodes = [{ ...comment, createdAt: null }];
        return {
          reviewThreads: {
            ...list([{ ...node, comments: { ...node.comments, nodes } }]),
            totalCount: 1,
          },
        };
      },
    ],
  ];
  for (const [name, more] of cases)
    test(name, async () => {
      await using on = await openReviews();
      // A whole read before it found nothing, which must not stand for a zero.
      await on.at(A, []);
      await on.at(A, [], more(on.now() + 1_000));
      expect(await on.bars()).toEqual([["absent", "absent"]]);
      await on.at(A, [thread("one", on.now() - MINUTE)]);
      expect(await on.bars()).toEqual([[1, 1]]);
    });

  test("and a round whose end was read in part stays open to doubt", async () => {
    await using on = await openReviews();
    await on.at(A, []);
    const at = on.now() + 1_000;
    const partial = { reviewThreads: page([thread("one", at, { total: 51 })]) };
    await on.at(B, [], partial);
    expect(await on.bars()).toEqual([
      ["absent", "absent"],
      ["absent", "absent"],
    ]);
  });

  test("and threads on several pages are read whole", async () => {
    await using on = await openReviews();
    on.scratch.advance(MINUTE);
    on.show(A, []);
    const at = on.now();
    on.reads.answer("JigPull", ({ variables }) => {
      const isFirst = variables.threads === null;
      const shown = isFirst ? thread("one", at) : thread("two", at);
      return pullAnswer({
        reviewThreads: {
          ...page([shown], isFirst ? "next" : undefined),
          totalCount: 2,
        },
      });
    });
    await on.read();
    expect(await on.bars()).toEqual([[2, 2]]);
  });
});

test("a comment counts in its round after it is deleted or edited", async () => {
  await using on = await openReviews();
  await on.at(A, []);
  const at = on.now() + 1_000;
  const review = [thread("one", at), thread("two", at), thread("three", at)];
  await on.at(A, review);
  // Deleted in the same round: its thread is gone, and the comment was made.
  await on.at(A, review.slice(0, 2));
  expect(await on.bars()).toEqual([[3, 2]]);
  await on.at(B, review.slice(0, 2));
  // Deleted and edited in the next one: the first round keeps what it saw.
  const edited = thread("two", at, {
    comments: [{ id: "two-1", by: REVIEWER, at, editedAt: on.now() + 1_000 }],
  });
  await on.at(B, [edited]);
  expect(await on.bars()).toEqual([
    [3, 2],
    [0, 1],
  ]);
});

test("a comment written just before the next commit belongs to the round it ended", async () => {
  await using on = await openReviews();
  await on.at(A, []);
  // No read comes between the comment and the commit.
  await on.at(B, [thread("one", on.now() + 1_000)]);
  expect(await on.bars()).toEqual([
    [1, 0],
    [0, 1],
  ]);
});

test("a thread resolved with the next commit was open when its round ended", async () => {
  await using on = await openReviews();
  const one = thread("one", on.now() + MINUTE + 1_000);
  await on.at(A, []);
  await on.at(A, [one]);
  await on.at(B, [{ ...one, resolved: true }]);
  expect(await on.bars()).toEqual([
    [1, 1],
    [0, 0],
  ]);
});

test("a head that is forced back starts a round without the earlier comments", async () => {
  await using on = await openReviews();
  await on.at(A, []);
  const one = thread("one", on.now() + 1_000);
  await on.at(A, [one]);
  await on.at(B, [one]);
  await on.at(A, [one]);
  await on.at(A, [one, thread("two", on.now() + 1_000)]);
  expect(await on.bars()).toEqual([
    [1, 1],
    [0, 1],
    [1, 2],
  ]);
});

test("of two reads at once only one is kept, and a stale one is read again", async () => {
  await using on = await openReviews();
  await on.at(A, []);
  const { hub } = on.hub;
  const captured = hub.captureSourceTarget(PULL);
  const early = await on.reads.github.read(PULL);
  await on.at(A, [thread("one", on.now() + 1_000)]);
  // The answer from before the comment arrives last.
  expect(await on.reads.refresher.settle(captured, early)).toBeUndefined();
  expect(await on.bars()).toEqual([[1, 1]]);
  await Promise.all([
    on.reads.refresher.refresh(PULL),
    on.reads.refresher.refresh(PULL, undefined, "pickup"),
  ]);
  expect(await on.bars()).toEqual([[1, 1]]);
  expect(on.kept("forge-review-page")).toBe(2);
});

test("a restart keeps the page and its read together", async () => {
  await using on = await openReviews();
  await on.at(A, []);
  await on.at(A, [thread("one", on.now() + 1_000)]);
  await on.hub.restart();
  expect(await on.bars()).toEqual([[1, 1]]);
  await on.at(B, [thread("one", on.now() - MINUTE, { resolved: true })]);
  expect((await on.bars()).at(-1)).toEqual([0, 0]);
});

test("a grant that no longer names the repository shows no round and no name", async () => {
  await using on = await openReviews();
  await on.at(A, [thread("one", on.now() + 1_000)]);
  await on.allow(["example-owner/else"]);
  const { status, payload } = await on.rounds();
  expect(status).toBe(403);
  for (const secret of [REPO, REVIEWER, "one-1", A])
    expect(JSON.stringify(payload)).not.toContain(secret);
});

test("a purge ends the rounds, and later comments on an older thread stay unread", async () => {
  await using on = await openReviews();
  await on.at(A, []);
  const at = on.now() + 1_000;
  await on.at(A, [thread("one", at)]);
  const purged = await on.hub.hub.purgeMeasurements({
    repositoryId: String(REPO_ID),
    repoId: REPO,
  });
  expect(purged.ok).toBe(true);
  expect(await on.bars()).toEqual([["withdrawn", "withdrawn"]]);
  const comments = [
    { id: "one-1", by: REVIEWER, at },
    { id: "one-2", by: REVIEWER, at: on.now() + MINUTE + 1_000 },
  ];
  await on.at(B, [thread("one", at)]);
  await on.at(B, [thread("one", at, { comments })]);
  expect((await on.bars()).at(-1)).toEqual(["absent", "absent"]);
});

test("the fields that only the Hub reads stay out of the merge fingerprint", () => {
  const shared = pullData({ reviewThreads: page([thread("one", 1_000)]) });
  const publisher = {
    ...shared,
    reviewThreads: {
      ...shared.reviewThreads,
      nodes: [
        {
          id: "one",
          isResolved: false,
          comments: {
            totalCount: 1,
            nodes: [
              {
                authorAssociation: "MEMBER",
                author: { __typename: "User" },
              },
            ],
          },
        },
      ],
    },
  };
  expect(readReadiness(shared, null).fingerprint).toBe(
    mergeReadFingerprint(publisher),
  );
});

describe("a pull request known before its reviews were recorded", () => {
  const MERGE = "c".repeat(40);
  const merged = (at: number) => ({
    state: "MERGED",
    mergedAt: iso(at),
    mergeCommit: { oid: MERGE, parents: { nodes: [{ oid: B }] } },
  });

  /** Reads as the release before this one kept them: without the review. */
  async function readEarlier(on: Reviews) {
    const captured = on.hub.hub.captureSourceTarget(PULL);
    const answer = await on.reads.github.read(PULL);
    assert(answer.ok && answer.value.kind === "found");
    const { reviewThreads: _unknown, ...value } = answer.value;
    expect(
      await on.reads.refresher.settle(captured, { ok: true, value }),
    ).toEqual(REFRESHED);
  }
  const fill = (on: Reviews) =>
    createReviewFill({
      refresher: on.reads.refresher,
      onDefect: ({ cause }) => {
        throw new Error(cause);
      },
      targets: () =>
        on.hub.hub.unreadReviews(
          PULL.partition,
          on.now() - REVIEW_FILL_MS,
          on.now(),
        ),
    }).list(String(REPO_ID), new AbortController().signal);

  async function mergedEarlier(on: Reviews) {
    const started = on.now() + MINUTE;
    const review = [
      thread("one", started + 1_000),
      thread("two", started + 2_000, { resolved: true }),
      thread("three", started + MINUTE + 1_000, { resolved: true }),
    ];
    on.scratch.advance(MINUTE);
    on.show(A, []);
    await readEarlier(on);
    on.scratch.advance(MINUTE);
    on.show(B, []);
    await readEarlier(on);
    on.scratch.advance(MINUTE);
    on.show(B, review, merged(on.now()));
    await readEarlier(on);
    expect(await on.bars()).toEqual([
      ["absent", "absent"],
      ["absent", "absent"],
    ]);
  }

  test("gets its bars from one later read, marked as such", async () => {
    await using on = await openReviews();
    await mergedEarlier(on);
    on.scratch.advance(DAY);
    const before = on.reads.requests.length;
    expect(await fill(on)).toEqual({ read: 1, holdUntilAtMs: null });
    expect(await fill(on)).toEqual({ read: 0, holdUntilAtMs: null });
    expect(on.reads.requests.length - before).toBe(1);
    // Nothing says when a thread was resolved, so its state then is unknown.
    expect(await on.bars()).toEqual([
      [2, "absent"],
      [1, "absent"],
    ]);
    const marks = async (headers?: Record<string, string>) =>
      (
        (await on.rounds(headers))
          .payload as unknown as WorkRoundsReply["payload"]
      ).rounds.map((round) => round.readLater);
    expect(await marks({ [ROUND_READS_HEADER]: "1" })).toEqual([true, true]);
    // An older client refuses a field it does not know.
    expect(await marks()).toEqual([undefined, undefined]);
  });

  test("is read again when an earlier release saw it merged", async () => {
    await using on = await openReviews();
    await on.at(A, []);
    expect(await on.bars()).toEqual([[0, 0]]);
    // This release is back after the one before it had read the merge.
    on.scratch.advance(MINUTE);
    const review = [thread("one", on.now() - 1_000)];
    on.show(A, review, merged(on.now()));
    await readEarlier(on);
    expect(await fill(on)).toEqual({ read: 1, holdUntilAtMs: null });
    expect(await fill(on)).toEqual({ read: 0, holdUntilAtMs: null });
    expect((await on.bars())[0]?.[0]).toBe(1);
  });

  test("is not read again when its merge was read with the review", async () => {
    await using on = await openReviews();
    await on.at(A, []);
    await on.at(A, [], merged(on.now()));
    expect(await fill(on)).toEqual({ read: 0, holdUntilAtMs: null });
  });

  test("is left alone a week after its merge", async () => {
    await using on = await openReviews();
    await mergedEarlier(on);
    on.scratch.advance(REVIEW_FILL_MS + 1);
    expect(await fill(on)).toEqual({ read: 0, holdUntilAtMs: null });
  });

  test("waits out the hold of a read that failed", async () => {
    await using on = await openReviews();
    await mergedEarlier(on);
    on.reads.answer("JigPull", () => refused("quota-wait"));
    const { read, holdUntilAtMs } = await fill(on);
    expect(read).toBe(0);
    assert(holdUntilAtMs);
    const before = on.reads.requests.length;
    expect(await fill(on)).toEqual({ read: 0, holdUntilAtMs: null });
    expect(on.reads.requests).toHaveLength(before);
  });

  test("is read a few at a time and no further once the budget is spent", async () => {
    const targets = Array.from({ length: 25 }, (_, index) => ({
      ...PULL,
      target: JSON.stringify(["pull", index + 1]),
    }));
    let asked = 0;
    let spentAt = Number.POSITIVE_INFINITY;
    const lister = createReviewFill({
      targets: () => targets,
      onDefect: () => undefined,
      refresher: {
        async refresh() {
          asked += 1;
          return asked < spentAt
            ? REFRESHED
            : {
                kind: "unread",
                reason: unread("budget-exhausted").failure.code,
                holdUntilAtMs: 5,
              };
        },
      },
    });
    const { signal } = new AbortController();
    expect(await lister.list("1", signal)).toEqual({
      read: REVIEW_FILL_READS,
      holdUntilAtMs: null,
    });
    asked = 0;
    spentAt = 3;
    expect(await lister.list("1", signal)).toEqual({
      read: 2,
      holdUntilAtMs: 5,
    });
    expect(asked).toBe(3);
  });
});
