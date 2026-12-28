// Scope: how a review becomes the rounds of a pull request, from GitHub's answer
// to what a viewer is told: whole and partial reads, comments that go away, a
// moved head, two reads at once, a restart, a narrowed grant, and what an open
// page is told of a read.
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
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { readReadiness } from "../../packages/hub/src/intake/github-readiness.ts";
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
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";

const MINUTE = 60_000;
const A = "a".repeat(40);
const B = "b".repeat(40);
const REVIEWER = "reviewer";
const AUTHOR = "author";
const WORK = `pull:${FORGE}:${REPO_ID}:7`;

const iso = (ms: number) =>
  Temporal.Instant.fromEpochMilliseconds(ms).toString();

const asking = { ...asAlice, "x-jig-work-rounds": "1" };
/** Told to a page that shows rounds, and to no other. */
const REVIEW_ONLY = { withRounds: true, without: false };

interface Said {
  readonly id: string;
  readonly by: string;
  readonly at: number;
  /** The commit its review names. GitHub names none once that is gone. */
  readonly on?: string | null;
  /** A review that is being written, which GitHub shows to its author. */
  readonly pending?: boolean;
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
    nodes: comments.map(({ id: commentId, by, at, on = A, pending }) => ({
      id: commentId,
      createdAt: iso(at),
      authorAssociation: "MEMBER",
      author: { __typename: "User" },
      reviewActor: { __typename: "User", login: by, databaseId: 9 },
      pullRequestReview: {
        state: pending ? "PENDING" : "COMMENTED",
        commit: on === null ? null : { oid: on },
      },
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
  async function open() {
    const { status, payload } = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      asking,
      frame("viewer.snapshot", { views: ["work"] }),
    );
    expect(status).toBe(200);
    const { rows, cursor } =
      payload as unknown as ViewerSnapshotReply["payload"];
    return { row: rows.find(({ workId }) => workId === WORK), cursor };
  }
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
    /** The rounds that the row of the pull request shows. */
    row: async () => (await open()).row?.reviewRounds,
    /** What a page opened now follows the feed from. */
    async follow() {
      const { cursor } = await open();
      const position = hub.hub.feedPosition(scratch.clock.now());
      const told = async (headers: Record<string, string>) => {
        const { status, payload } = await ask(
          hub,
          "feed",
          "/feed/changes",
          headers,
          frame("viewer.changes", { cursor }),
        );
        expect(status).toBe(200);
        const { updates } = payload as unknown as ViewerBatchReply["payload"];
        return updates.length > 0;
      };
      return {
        /** Who is told of what came since: a page that shows rounds, and one
         * of an older app that does not. */
        told: async () => ({
          withRounds: await told(asking),
          without: await told(asAlice),
        }),
        /** Whether what came since waits to be sent with what follows it. */
        isBatched: () =>
          hub.hub.feedChanges(
            position,
            scratch.clock.now(),
            [String(REPO_ID)],
            true,
          )?.canWait,
      };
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

/** A thread that its reviewer opened on commit `on`. */
const thread = (
  id: string,
  at: number,
  { on, ...more }: Partial<Omit<Thread, "id"> & Pick<Said, "on">> = {},
): Thread => ({
  id,
  comments: [
    { id: `${id}-1`, by: REVIEWER, at, ...(on === undefined ? {} : { on }) },
  ],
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
          { id: `${id}-2`, by: AUTHOR, at: on.now() + 1_000, on: B },
        ],
      }));
      await on.at(B, answered);
      expect(await on.bars()).toEqual([
        [3, 3],
        [0, 0],
      ]);
      await on.at(B, [
        ...answered,
        thread("four", on.now() + 1_000, { on: B }),
      ]);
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

test("a comment counts in its round after it is deleted", async () => {
  await using on = await openReviews();
  await on.at(A, []);
  const at = on.now() + 1_000;
  const review = [thread("one", at), thread("two", at), thread("three", at)];
  await on.at(A, review);
  // Deleted in the same round: its thread is gone, and the comment was made.
  await on.at(A, review.slice(0, 2));
  expect(await on.bars()).toEqual([[3, 2]]);
  await on.at(B, review.slice(0, 2));
  // Deleted in the next one: the first round keeps what it saw.
  await on.at(B, [thread("two", at)]);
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
    { id: "one-2", by: REVIEWER, at: on.now() + MINUTE + 1_000, on: B },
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

test("the rounds an earlier release left unread come with the next ordinary read, marked", async () => {
  await using on = await openReviews();
  // As that release kept a read: without the review.
  on.scratch.advance(MINUTE);
  on.show(A, []);
  const captured = on.hub.hub.captureSourceTarget(PULL);
  const answer = await on.reads.github.read(PULL);
  assert(answer.ok && answer.value.kind === "found");
  const { reviewThreads: _unknown, ...value } = answer.value;
  expect(
    await on.reads.refresher.settle(captured, { ok: true, value }),
  ).toEqual(REFRESHED);
  expect(await on.bars()).toEqual([["absent", "absent"]]);
  await on.at(B, [thread("one", on.now() + 1_000)]);
  // Nothing says when a thread was resolved, so its state then is unknown.
  expect(await on.bars()).toEqual([
    [1, "absent"],
    [0, 1],
  ]);
  const marks = async (headers?: Record<string, string>) =>
    (
      (await on.rounds(headers))
        .payload as unknown as WorkRoundsReply["payload"]
    ).rounds.map(({ readLater }) => readLater);
  expect(await marks({ [ROUND_READS_HEADER]: "1" })).toEqual([true, undefined]);
  // An older client refuses a field it does not know.
  expect(await marks()).toEqual([undefined, undefined]);
});

describe("no figure without a whole read behind it", () => {
  test("a review that is being written leaves the round unread", async () => {
    await using on = await openReviews();
    const pending = {
      __typename: "PullRequestReview",
      id: "review-1",
      fullDatabaseId: "1",
      state: "PENDING",
      submittedAt: null,
      commit: { oid: A },
      author: { __typename: "User", login: REVIEWER, databaseId: 9 },
    };
    await on.at(A, [], { timelineItems: list([pending]) });
    expect(await on.bars()).toEqual([["absent", "absent"]]);
    const at = on.now() + 1_000;
    const unsent = [{ id: "one-1", by: REVIEWER, at, pending: true }];
    await on.at(A, [thread("one", at, { comments: unsent })]);
    expect(await on.bars()).toEqual([["absent", "absent"]]);
    await on.at(A, [thread("one", at)]);
    expect(await on.bars()).toEqual([[1, 1]]);
  });

  test("a page that fails after a whole read shows the gap, here and on the row", async () => {
    await using on = await openReviews();
    await on.at(A, []);
    expect(await on.bars()).toEqual([[0, 0]]);
    on.scratch.advance(MINUTE);
    const shown = {
      ...page([thread("one", on.now())], "next"),
      totalCount: 2,
    };
    let isBroken = true;
    on.reads.answer("JigPull", ({ variables }) => {
      if (variables.threads !== null && isBroken)
        return refused("invalid-reply");
      return pullAnswer({
        updatedAt: iso(on.now()),
        headRefOid: A,
        reviewThreads:
          variables.threads === null
            ? shown
            : { ...page([thread("two", on.now())]), totalCount: 2 },
      });
    });
    const opened = await on.follow();
    expect(await on.reads.refresher.refresh(PULL)).toMatchObject({
      kind: "unread",
    });
    expect(await on.bars()).toEqual([["absent", "absent"]]);
    expect(await on.row()).toMatchObject({
      newComments: ["absent"],
      openThreads: "absent",
    });
    // An open page is told of the gap, and of its end.
    expect(await opened.told()).toEqual(REVIEW_ONLY);
    isBroken = false;
    on.scratch.advance(MINUTE);
    await on.read();
    expect(await on.bars()).toEqual([[2, 2]]);
    expect(await on.row()).toMatchObject({ newComments: [2], openThreads: 2 });
  });

  test("a failed read leaves the rounds before it as they were read", async () => {
    await using on = await openReviews();
    await on.at(A, []);
    await on.at(A, [thread("one", on.now())]);
    await on.at(B, [thread("one", on.now() - MINUTE)]);
    on.scratch.advance(MINUTE);
    on.reads.answer("JigPull", () => refused("invalid-reply"));
    await on.reads.refresher.refresh(PULL);
    expect(await on.bars()).toEqual([
      [1, 1],
      ["absent", "absent"],
    ]);
  });
});

describe("a comment belongs to the commit it was written on", () => {
  test("also when the next read comes after the push", async () => {
    await using on = await openReviews();
    await on.at(A, []);
    // Pushed and reviewed before the Hub reads again.
    await on.at(B, [thread("one", on.now() + 1_000, { on: B })]);
    expect(await on.bars()).toEqual([
      [0, 0],
      [1, 1],
    ]);
    expect(await on.row()).toMatchObject({ newComments: [0, 1] });
  });

  test("and to no round when GitHub names no commit or one that was never read", async () => {
    for (const where of [null, "c".repeat(40)]) {
      await using on = await openReviews();
      await on.at(A, []);
      await on.at(B, [thread("one", on.now() + 1_000, { on: where })]);
      expect(await on.bars()).toEqual([
        ["absent", 0],
        [0, 1],
      ]);
    }
  });

  test("and on a commit with two rounds, to the one that holds its time", async () => {
    await using on = await openReviews();
    await on.at(A, []);
    await on.at(B, []);
    // Written on the first commit while the second one was at the head.
    const late = thread("one", on.now() + 1_000);
    await on.at(A, [late]);
    expect(await on.bars()).toEqual([
      ["absent", 0],
      [0, 0],
      ["absent", 1],
    ]);
  });
});

describe("what an open page is told of a read", () => {
  test("nothing, when a comment is edited or answered", async () => {
    await using on = await openReviews();
    await on.at(A, []);
    const at = on.now();
    await on.at(A, [thread("one", at)]);
    const opened = await on.follow();
    const said = { id: "one-1", by: REVIEWER, at };
    const answer = { id: "one-2", by: AUTHOR, at };
    // An edit moves nothing but the time of the pull request.
    for (const comments of [[said], [said], [said, answer]]) {
      on.scratch.advance(1_000);
      on.show(A, [thread("one", at, { comments })]);
      await on.read();
    }
    expect(await opened.told()).toEqual({ withRounds: false, without: false });
    expect(await on.bars()).toEqual([[1, 1]]);
  });

  test("a change of its review alone, when a comment is new", async () => {
    await using on = await openReviews();
    await on.at(A, []);
    const opened = await on.follow();
    await on.at(A, [thread("one", on.now(), { resolved: true })]);
    expect(await opened.told()).toEqual(REVIEW_ONLY);
    expect(opened.isBatched()).toBe(true);
    // An older app shows the count of open threads as well.
    await on.at(A, [thread("one", on.now()), thread("two", on.now())]);
    expect(await opened.told()).toEqual({ withRounds: true, without: true });
    expect(opened.isBatched()).toBe(true);
  });

  test("that an approval holds for longer, before the end it knows of", async () => {
    await using on = await openReviews();
    await on.at(A, []);
    const opened = await on.follow();
    let passed = 0;
    for (; passed < 10 && !(await opened.told()).without; passed += 1)
      await on.at(A, []);
    // An approval is taken to hold for ten minutes from its read.
    expect(passed).toBeGreaterThan(1);
    expect(passed).toBeLessThan(6);
    expect(opened.isBatched()).toBe(true);
  });

  test("the new deadline of a pull request that the Hub judges, with each read", async () => {
    await using on = await openReviews("opened by the Hub");
    await on.at(A, []);
    const { serial } = on.hub.hub.feedPosition(on.now());
    const opened = await on.follow();
    await on.at(A, []);
    // What notifies a device keeps that deadline too.
    const work = on.hub.hub.changedWorkSince(serial, 10)?.work;
    expect([...(work?.keys() ?? [])]).toEqual([WORK]);
    expect(await opened.told()).toEqual({ withRounds: true, without: true });
    expect(opened.isBatched()).toBe(true);
  });

  test("what a reviewer did, which the detail lists", async () => {
    await using on = await openReviews();
    await on.at(A, []);
    const opened = await on.follow();
    const review = {
      __typename: "PullRequestReview",
      id: "review-1",
      fullDatabaseId: "1",
      state: "COMMENTED",
      submittedAt: iso(on.now()),
      commit: { oid: A },
      author: { __typename: "User", login: REVIEWER, databaseId: 9 },
    };
    await on.at(A, [], { timelineItems: list([review]) });
    expect(await opened.told()).toEqual({ withRounds: true, without: true });
    expect(opened.isBatched()).toBe(true);
  });

  test("an ordinary change, when the pull request itself changed", async () => {
    await using on = await openReviews();
    await on.at(A, []);
    const opened = await on.follow();
    await on.at(A, [], { title: "Another title" });
    expect(await opened.told()).toEqual({ withRounds: true, without: true });
    expect(opened.isBatched()).toBe(false);
  });
});
