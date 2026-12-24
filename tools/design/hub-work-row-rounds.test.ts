// Scope: the review rounds that each Work row carries: the same in the list, the
// detail, the snapshot and the feed, the same as `work.rounds` answers, only for
// a client that asks, and read at once for a whole page.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import type {
  ViewerBatchReply,
  ViewerRowUpdate,
  ViewerSnapshotReply,
  WorkListReply,
  WorkShowReply,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  WORK_ROUNDS_PATH,
  type WorkRoundsReply,
} from "../../packages/protocol/src/work-rounds.ts";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { currentlyOpenComments } from "../../packages/hub/src/storage/measurement/rounds.ts";
import { readRowRounds } from "../../packages/hub/src/storage/measurement/row-rounds.ts";
import { repoPartition } from "../../packages/hub/src/storage/records.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  type Scratch,
  type TestHub,
} from "../packages/hub-enrollment-fixture.ts";
import {
  ALICE,
  asAlice,
  ask,
  DAY,
  frame,
  HOUR,
  refused,
} from "../packages/hub-viewer-requests.ts";
import {
  commitForge,
  commitReview,
  reviewThread,
} from "./hub-rounds-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";

const dialect = new SQLiteSyncDialect();
const WIDGETS = { repositoryId: "repo-a", repoId: "example/alpha" };
const OTHER = { repositoryId: "repo-b", repoId: "example/beta" };
const asking = { ...asAlice, "x-jig-work-rounds": "1" };
const pullId = (prNumber: number) =>
  `pull:github.com:${WIDGETS.repositoryId}:${prNumber}`;

const allow = (hub: TestHub, ...repositories: string[]) =>
  hub.admin.allowViewer({
    viewer: ALICE,
    capabilities: ["work.read"],
    repositories,
    fleetScope: "all",
    lifetimeMs: 90 * DAY,
    actor: "operator",
  });

async function opened(scratch: Scratch) {
  const hub = await openHub(scratch, "row-rounds", {
    repositories: [WIDGETS, OTHER],
  });
  for (const { repositoryId } of [WIDGETS, OTHER])
    await hub.hub.addPartition(repoPartition("github.com", repositoryId));
  await allow(hub, WIDGETS.repoId);
  return hub;
}

async function read<T>(
  hub: TestHub,
  path: string,
  kind: string,
  payload: object,
  headers: Record<string, string>,
) {
  const reply = await ask(hub, "feed", path, headers, frame(kind, payload));
  expect([path, reply.status]).toEqual([path, 200]);
  return reply.payload as unknown as T;
}

/** The row in the list, in its detail and in the first page of the feed. */
async function rowsOf(
  hub: TestHub,
  workId: string,
  headers: Record<string, string> = asking,
) {
  const { items } = await read<WorkListReply["payload"]>(
    hub,
    "/feed/work/list",
    "work.list",
    {},
    headers,
  );
  const { row } = await read<WorkShowReply["payload"]>(
    hub,
    "/feed/work/show",
    "work.show",
    { workId },
    headers,
  );
  const { rows, cursor } = await read<ViewerSnapshotReply["payload"]>(
    hub,
    "/feed/snapshot",
    "viewer.snapshot",
    { views: ["work"] },
    headers,
  );
  const named = (found: readonly ViewerRowUpdate[]) =>
    found.find((item) => item.workId === workId);
  return { rows: [named(items), row, named(rows)], cursor };
}

/** The rounds of a row, which every reply gives alike. */
async function roundsOf(hub: TestHub, workId: string) {
  const [first, ...others] = (await rowsOf(hub, workId)).rows.map(
    (row) => row?.reviewRounds,
  );
  for (const other of others) expect(other).toEqual(first);
  return first;
}

/** What `work.rounds` answers for each of the newest rounds. */
async function chartOf(hub: TestHub, workId: string) {
  const { rounds } = await read<WorkRoundsReply["payload"]>(
    hub,
    WORK_ROUNDS_PATH,
    "work.rounds",
    { workId },
    asAlice,
  );
  return rounds.map(({ newComments }) =>
    newComments.kind === "measured" ? newComments.count : newComments.kind,
  );
}

/** Three rounds of a pull request: two comments, a measured zero, unread. */
async function threeRounds(hub: TestHub, prNumber: number, base: number) {
  const heads = [sha("1"), sha("2"), sha("3")] as const;
  for (const [index, headSha] of heads.entries())
    await commitForge(hub, WIDGETS, prNumber, base + (3 * index + 1) * HOUR, {
      headSha,
    });
  const commented = [base + HOUR + 1_000, base + HOUR + 2_000];
  await commitReview(
    hub,
    WIDGETS,
    { prNumber, headSha: heads[0], observedAtMs: base + 2 * HOUR },
    [reviewThread("t-1", commented), reviewThread("t-2", [])],
  );
  await commitReview(
    hub,
    WIDGETS,
    { prNumber, headSha: heads[1], observedAtMs: base + 5 * HOUR },
    [reviewThread("t-1", commented)],
  );
  return heads;
}

test("a row carries its rounds, tells zero from unread, and changes when a round is read", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await opened(scratch);
  const [, , last] = await threeRounds(hub, 7, base);
  const workId = pullId(7);
  expect(await roundsOf(hub, workId)).toEqual({
    count: 3,
    newComments: [2, 0, "absent"] as (number | "absent")[],
    comments: 2,
    partial: true as const,
    openThreads: 1,
    openThreadsRound: 2,
  });
  expect(await chartOf(hub, workId)).toEqual([2, 0, "absent"]);

  // An older client keeps the row it knows.
  for (const row of (await rowsOf(hub, workId, asAlice)).rows) {
    expect(row).toMatchObject({ workId });
    expect(row).not.toHaveProperty("reviewRounds");
  }

  const { cursor } = await rowsOf(hub, workId);
  await commitReview(
    hub,
    WIDGETS,
    { prNumber: 7, headSha: last, observedAtMs: base + 8 * HOUR },
    [reviewThread("t-3", [base + 7 * HOUR + 1_000])],
  );
  const after = {
    count: 3,
    newComments: [2, 0, 1],
    comments: 3,
    openThreads: 1,
  };
  const batch = await read<ViewerBatchReply["payload"]>(
    hub,
    "/feed/changes",
    "viewer.changes",
    { cursor },
    asking,
  );
  expect(
    batch.updates.find((row) => row.workId === workId)?.reviewRounds,
  ).toEqual(after);
  expect(await roundsOf(hub, workId)).toEqual(after);
});

test("a complete page cannot establish a thread state changed after that read", () => {
  const page = {
    complete: true,
    observedAtMs: 2000,
    headSha: sha("1"),
    threadIds: new Set(["thread"]),
  };
  const thread = {
    threadId: "thread",
    observedAtMs: 1999,
    resolved: false,
    comments: [{ id: "c", author: "rev", createdAtMs: 1000 }],
  };
  expect(currentlyOpenComments([page], [thread])?.size).toBe(1);
  expect(
    currentlyOpenComments(
      [page],
      [thread, { ...thread, observedAtMs: 2001, resolved: true }],
    ),
  ).toBeUndefined();
});

test("current open comments follow their original round and change after resolution", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await opened(scratch);
  const [, , headSha] = await threeRounds(hub, 7, base);
  const workId = pullId(7);
  const headers = { ...asking, "x-jig-review-open-comments": "1" };
  const first = reviewThread("t-1", [base + HOUR + 1_000, base + HOUR + 2_000]);
  const newest = { prNumber: 7, headSha, observedAtMs: base + 8 * HOUR };
  await commitReview(hub, WIDGETS, newest, [first]);

  const check = async (count: number) => {
    for (const row of (await rowsOf(hub, workId, headers)).rows)
      expect(row?.reviewRounds?.openComments).toEqual([count, 0, 0]);
    const reply = await read<WorkRoundsReply["payload"]>(
      hub,
      WORK_ROUNDS_PATH,
      "work.rounds",
      { workId },
      headers,
    );
    expect(reply.rounds.map(({ openComments }) => openComments)).toEqual(
      [count, 0, 0].map((count) => ({ kind: "measured", count })),
    );
  };
  await check(2);
  await commitReview(
    hub,
    WIDGETS,
    { ...newest, observedAtMs: newest.observedAtMs + 1 },
    [{ ...first, threadRevision: 2, resolved: true }],
  );
  await check(0);
  expect(await roundsOf(hub, workId)).not.toHaveProperty("openComments");
});

test("a trusted read updates current open comments when only resolution changes", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await opened(scratch);
  const headSha = sha("1");
  const comment = {
    commentId: "first",
    author: "rev",
    headSha,
    createdAtMs: base + HOUR + 100,
  };
  const thread = { threadId: "thread", resolved: false, comments: [comment] };
  await commitForge(hub, WIDGETS, 7, base + HOUR, { headSha });
  await commitReview(
    hub,
    WIDGETS,
    { prNumber: 7, headSha, observedAtMs: base + HOUR + 500 },
    [reviewThread(thread.threadId, [comment.createdAtMs])],
  );
  const headers = { ...asking, "x-jig-review-open-comments": "1" };
  const reread = async (round: number, resolved: boolean) => {
    await commitForge(
      hub,
      WIDGETS,
      7,
      base + HOUR + round * 1000,
      { headSha },
      [{ ...thread, resolved }],
    );
    const [row] = (await rowsOf(hub, pullId(7), headers)).rows;
    expect(row?.reviewRounds?.newComments).toEqual([1]);
    return row?.reviewRounds?.openComments;
  };
  expect(await reread(1, false)).toEqual([1]);
  expect(await reread(2, true)).toEqual([0]);
  expect(await reread(3, false)).toEqual([1]);
  await commitForge(hub, WIDGETS, 7, base + HOUR + 4000, { headSha }, [
    { ...thread, comments: [comment, { ...comment, commentId: "second" }] },
  ]);
  const [ambiguous] = (await rowsOf(hub, pullId(7), headers)).rows;
  expect(ambiguous?.reviewRounds?.newComments).toEqual(["absent"]);
});

const earlyRounds = {
  count: 3,
  newComments: [2, 0, "absent"] as (number | "absent")[],
  comments: 2,
  partial: true as const,
  openThreads: 1,
  openThreadsRound: 2,
};
const laterRounds = {
  count: 3,
  newComments: [2, 0, 1],
  comments: 3,
  openThreads: 1,
};

async function snapshotWithPosition(hub: TestHub, payload: object) {
  const response = await fetch(`${hub.listeners.feed?.origin}/feed/snapshot`, {
    method: "POST",
    headers: { "content-type": "application/json", ...asking },
    body: JSON.stringify(frame("viewer.snapshot", payload)),
  });
  expect(response.status).toBe(200);
  const { payload: page } = (await response.json()) as ViewerSnapshotReply;
  return { ...page, viewPosition: response.headers.get("x-jig-view-position") };
}

/** Run one snapshot read that commits a newer review page while it yields. */
async function snapshotDuringReviewUpdate(
  hub: TestHub,
  payload: object,
  commits: () => Promise<void>,
) {
  const original = hub.hub.readViewer;
  let committed = false;
  hub.hub.readViewer = (at, run, signal) =>
    original(
      at,
      (view, turn) =>
        run(view, async (force) => {
          if (!committed) {
            committed = true;
            await commits();
          }
          await turn(force);
        }),
      signal,
    );
  try {
    const page = await snapshotWithPosition(hub, payload);
    expect(committed).toBe(true);
    return page;
  } finally {
    hub.hub.readViewer = original;
  }
}

test("a first snapshot page shows the rounds of its own position", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await opened(scratch);
  const [, , headSha] = await threeRounds(hub, 7, base);
  const page = await snapshotDuringReviewUpdate(
    hub,
    { views: ["work"], limit: 1 },
    () =>
      commitReview(
        hub,
        WIDGETS,
        { prNumber: 7, headSha, observedAtMs: base + 8 * HOUR },
        [reviewThread("t-3", [base + 7 * HOUR + 1_000])],
      ),
  );
  expect(page.rows[0]?.reviewRounds).toEqual(earlyRounds);
  const batch = await read<ViewerBatchReply["payload"]>(
    hub,
    "/feed/changes",
    "viewer.changes",
    { cursor: page.cursor },
    asking,
  );
  expect(
    batch.updates.find((row) => row.workId === pullId(7))?.reviewRounds,
  ).toEqual(laterRounds);
});

test("a kept snapshot page and its rounds stay at one position", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await opened(scratch);
  const numbers = [7, 8];
  const updates: { prNumber: number; headSha: string }[] = [];
  for (const prNumber of numbers) {
    const [, , headSha] = await threeRounds(hub, prNumber, base);
    updates.push({ prNumber, headSha });
  }
  const first = await snapshotDuringReviewUpdate(
    hub,
    { views: ["work"], limit: 1 },
    async () => {
      for (const [index, { prNumber, headSha }] of updates.entries())
        await commitReview(
          hub,
          WIDGETS,
          {
            prNumber,
            headSha,
            observedAtMs: base + 8 * HOUR + index,
          },
          [reviewThread(`t-3-${prNumber}`, [base + 7 * HOUR + 1_000])],
        );
    },
  );
  expect(first.page.hasMore).toBe(true);
  const next = await snapshotWithPosition(hub, {
    views: ["work"],
    limit: 1,
    pageCursor: first.page.nextCursor,
  });
  expect(first.viewPosition).toMatch(/^\d+:\d+$/);
  expect(next.viewPosition).toBe(first.viewPosition);
  const rows = [...first.rows, ...next.rows];
  for (const prNumber of numbers)
    expect(
      rows.find((row) => row.workId === pullId(prNumber))?.reviewRounds,
    ).toEqual(earlyRounds);
  const batch = await read<ViewerBatchReply["payload"]>(
    hub,
    "/feed/changes",
    "viewer.changes",
    { cursor: first.cursor },
    asking,
  );
  for (const prNumber of numbers)
    expect(
      batch.updates.find((row) => row.workId === pullId(prNumber))
        ?.reviewRounds,
    ).toEqual(laterRounds);
});

test("a burst coalesces by row and stays off a feed that did not ask for rounds", async () => {
  using scratch = enrollmentScratch();
  await using hub = await opened(scratch);
  const startedAtMs = scratch.clock.now() + HOUR;
  const headSha = sha("1");
  for (const number of [7, 8])
    await commitForge(hub, WIDGETS, number, startedAtMs, { headSha });
  const { cursor } = await rowsOf(hub, pullId(7));
  const changes = (headers: Record<string, string>, waitMs = 0) =>
    read<ViewerBatchReply["payload"]>(
      hub,
      "/feed/changes",
      "viewer.changes",
      { cursor, waitMs },
      headers,
    );
  const pending = changes(asking, 1_000);
  for (let page = 0; page < 12; page++) {
    await commitReview(
      hub,
      WIDGETS,
      {
        prNumber: 7 + (page % 2),
        headSha,
        observedAtMs: startedAtMs + 1_000 + page,
      },
      [],
    );
  }
  expect((await pending).updates.map(({ workId }) => workId).sort()).toEqual([
    pullId(7),
    pullId(8),
  ]);
  expect((await changes(asAlice)).updates).toEqual([]);
});

test("a row shows the newest twenty rounds, and counts and adds up all of them", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await opened(scratch);
  for (let round = 1; round <= 23; round++) {
    const headSha = round.toString(16).padStart(40, "0");
    const startedAtMs = base + round * HOUR;
    await commitForge(hub, WIDGETS, 7, startedAtMs, { headSha });
    await commitReview(
      hub,
      WIDGETS,
      { prNumber: 7, headSha, observedAtMs: startedAtMs + 60_000 },
      [reviewThread(`t-${round}`, [startedAtMs + 1_000], true)],
    );
  }
  expect(await roundsOf(hub, pullId(7))).toEqual({
    count: 23,
    newComments: Array(20).fill(1),
    comments: 23,
    openThreads: 0,
  });
});

/** An offer for the pull request that also rests on the other repository. */
async function offerAcross(scratch: Scratch, hub: TestHub, base: number) {
  const host = openHost(scratch, hub);
  const enrolled = await host.join();
  const inputs = [WIDGETS, OTHER].map(({ repositoryId }) => {
    const partition = repoPartition("github.com", repositoryId);
    const target = JSON.stringify(["pull", 7]);
    const { watermark } = hub.hub.captureSourceTarget({ partition, target });
    return { partition, target, watermark };
  });
  expect(
    await hub.hub.recordWorkOffer({
      hostId: enrolled.hostId,
      boot: enrolled.incarnation,
      grantRevision: enrolled.grantRevision,
      workId: pullId(7),
      offerId: "offer-across",
      target: pullId(7),
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 5,
      expiresAtMs: base + 30 * DAY,
      targets: [
        {
          kind: "branch",
          sourceInstanceId: "github.com",
          repositoryId: WIDGETS.repositoryId,
          ref: "refs/heads/across",
        },
      ],
      inputs,
    }),
  ).toMatchObject({ ok: true });
}

const snapshotQuery = { views: ["work"], limit: 1 };

async function firstOfTwo(scratch: Scratch, hub: TestHub, base: number) {
  await threeRounds(hub, 7, base);
  await threeRounds(hub, 8, base + 2 * HOUR);
  scratch.advance(DAY);
  const first = await read<ViewerSnapshotReply["payload"]>(
    hub,
    "/feed/snapshot",
    "viewer.snapshot",
    snapshotQuery,
    asking,
  );
  expect(first.rows[0]?.workId).toBe(pullId(8));
  assert(first.page.nextCursor, "expected a kept second page");
  return first.page.nextCursor;
}

const nextSnapshot = (hub: TestHub, pageCursor: string) =>
  ask(
    hub,
    "feed",
    "/feed/snapshot",
    asking,
    frame("viewer.snapshot", { ...snapshotQuery, pageCursor }),
  );

test("a kept page ends when an offer makes its rounds private", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await opened(scratch);
  await commitForge(hub, OTHER, 7, base + HOUR);
  const cursor = await firstOfTwo(scratch, hub, base);
  await offerAcross(scratch, hub, base);
  expect(await roundsOf(hub, pullId(7))).toMatchObject({
    comments: "withheld",
  });
  expect(await nextSnapshot(hub, cursor)).toEqual(
    refused(400, "cursor-invalid"),
  );
});

test("a purge ends a kept page before its cursor expires", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await opened(scratch);
  const cursor = await firstOfTwo(scratch, hub, base);
  expect((await nextSnapshot(hub, cursor)).status).toBe(200);
  scratch.advance(1);
  expect(await hub.hub.purgeMeasurements(OTHER)).toMatchObject({ ok: true });
  expect((await nextSnapshot(hub, cursor)).status).toBe(200);
  expect(await hub.hub.purgeMeasurements(WIDGETS)).toMatchObject({ ok: true });
  expect(await roundsOf(hub, pullId(7))).toMatchObject({
    comments: "withdrawn",
  });
  expect(await nextSnapshot(hub, cursor)).toEqual(
    refused(400, "cursor-invalid"),
  );
});

test("a snapshot checks cancellation between bounded round reads", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await opened(scratch);
  for (let prNumber = 7; prNumber < 209; prNumber++) {
    await commitForge(hub, WIDGETS, prNumber, base + HOUR);
  }
  const original = hub.hub.readViewer;
  const batches: number[] = [];
  let checkedBetweenReads = false;
  hub.hub.readViewer = (at, run, signal) =>
    original(
      at,
      (view, turn) =>
        run(
          {
            ...view,
            rowRounds(reader, ids) {
              batches.push(ids.length);
              return view.rowRounds(reader, ids);
            },
          },
          async (force) => {
            if (batches.length === 1) checkedBetweenReads = true;
            await turn(force);
          },
        ),
      signal,
    );
  try {
    await read<ViewerSnapshotReply["payload"]>(
      hub,
      "/feed/snapshot",
      "viewer.snapshot",
      snapshotQuery,
      asking,
    );
    expect(batches).toEqual([200, 2]);
    expect(checkedBetweenReads).toBe(true);
  } finally {
    hub.hub.readViewer = original;
  }
});

test("rounds that rest on a hidden repository are withheld, total and all", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await opened(scratch);
  await commitForge(hub, OTHER, 7, base + HOUR);
  await threeRounds(hub, 7, base);
  await offerAcross(scratch, hub, base);
  await allow(hub, WIDGETS.repoId, OTHER.repoId);
  expect(await roundsOf(hub, pullId(7))).toMatchObject({ comments: 2 });

  await allow(hub, WIDGETS.repoId);
  const hidden = Array(3).fill("withheld");
  expect(await roundsOf(hub, pullId(7))).toEqual({
    count: 3,
    newComments: hidden,
    comments: "withheld",
    openThreads: "withheld",
  });
  expect(await chartOf(hub, pullId(7))).toEqual(hidden);
});

test("rounds whose evidence was erased are withdrawn, not unread", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await opened(scratch);
  await threeRounds(hub, 7, base);
  const { rows, cursor } = await rowsOf(hub, pullId(7));
  expect(rows[0]?.reviewRounds?.comments).toBe(2);
  scratch.advance(DAY);
  expect(await hub.hub.purgeMeasurements(WIDGETS)).toMatchObject({ ok: true });
  const batch = await read<ViewerBatchReply["payload"]>(
    hub,
    "/feed/changes",
    "viewer.changes",
    { cursor },
    asking,
  );
  expect(batch.scopeInvalidation).toEqual({ reason: "scope-changed" });
  const rounds = await roundsOf(hub, pullId(7));
  const chart = await chartOf(hub, pullId(7));
  expect(rounds?.newComments).toEqual(chart as never);
  expect(rounds).toMatchObject({
    newComments: Array(3).fill("withdrawn"),
    comments: "withdrawn",
    openThreads: "withdrawn",
  });
});

/** The same reads, with every statement noted. */
function counting(db: Queries) {
  let count = 0;
  const all = ((query: Parameters<Queries["all"]>[0]) => {
    count++;
    return db.all(query);
  }) as Queries["all"];
  return { tx: { all, run: db.run.bind(db) }, count: () => count };
}

test("a page of rows takes as many reads as one row", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await opened(scratch);
  const numbers = [7, 8, 9, 10, 11];
  for (const prNumber of numbers) await threeRounds(hub, prNumber, base);
  using stored = new Database(hub.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  const grant = stored
    .query<{ subject: string; revision: bigint }, []>(
      "SELECT subject,grant_rev AS revision FROM access_revision WHERE p='work'",
    )
    .get();
  assert(grant, "expected the grant");
  const reader = {
    subject: grant.subject,
    grantRevision: Number(grant.revision),
    repositories: [WIDGETS],
  };
  const taken = [numbers.slice(0, 1), numbers].map((page) => {
    const { tx, count } = counting(drizzle(stored));
    const found = readRowRounds(tx, reader, page.map(pullId), base + DAY);
    expect(found.size).toBe(page.length);
    return count();
  });
  expect(taken[1]).toBe(taken[0] ?? 0);
  expect(taken[0]).toBeGreaterThan(0);

  // Each read leads to the pulls of the page, not through their repository.
  const db = drizzle(stored);
  const plans: string[][] = [];
  const planned: Queries = {
    run: db.run.bind(db),
    all<T>(query: SQL): T[] {
      const { sql: text } = dialect.sqlToQuery(query);
      if (/head_change|family='approval'/.test(text))
        plans.push(
          db
            .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
            .map(({ detail }) => detail)
            .filter((line) => /^(SEARCH|SCAN) (c|e|event_record)\b/.test(line)),
        );
      return db.all<T>(query);
    },
  };
  // An issue and its pull request name one pull twice.
  const twice = [...numbers, 7].map(pullId);
  expect(readRowRounds(planned, reader, twice, base + DAY)).toEqual(
    readRowRounds(db, reader, numbers.map(pullId), base + DAY),
  );
  expect(plans).toHaveLength(2);
  for (const lines of plans) {
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("binding=?");
  }
});

test("reads of one moment and revision count in the order of their events", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await opened(scratch);
  for (const at of [1, 2, 3])
    await commitForge(hub, WIDGETS, 7, base + at * HOUR, {
      headSha: sha(String(at)),
    });
  using stored = new Database(hub.config.databasePath, { safeIntegers: true });
  // Stored one after the other as 1, 1, 2; their events say 1, 2, 1.
  const events = [
    ["a", "1"],
    ["c", "1"],
    ["b", "2"],
  ] as const;
  // A stored read never changes, so they are stored once more as these.
  stored.run(
    "CREATE TEMP TABLE read AS SELECT * FROM observation WHERE source='forge' ORDER BY observed_ms",
  );
  stored.run("DELETE FROM observation WHERE source='forge'");
  for (const [index, [event, head]] of events.entries())
    stored
      .query(
        `UPDATE read SET occurred_ms=?,observed_ms=?,revision=1,event_id=?,
          details=json_set(details,'$.observation.headSha',?) WHERE rowid=?`,
      )
      .run(index, base + HOUR, event, sha(head), index + 1);
  const { changes } = stored.run(
    "INSERT INTO observation SELECT * FROM read ORDER BY rowid",
  );
  expect(changes).toBe(events.length);
  const grant = stored
    .query<{ subject: string; revision: bigint }, []>(
      "SELECT subject,grant_rev AS revision FROM access_revision WHERE p='work'",
    )
    .get();
  assert(grant, "expected the grant");
  const reader = {
    subject: grant.subject,
    grantRevision: Number(grant.revision),
    repositories: [WIDGETS],
  };
  const found = readRowRounds(drizzle(stored), reader, [pullId(7)], base + DAY);
  expect(found.get(pullId(7))?.count).toBe(3);
});
