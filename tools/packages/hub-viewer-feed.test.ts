// Scope: the viewer feed of a whole Hub over its real listeners: what a
// snapshot shows of Work and Merge, how changes follow from its cursor, and
// that neither tells a viewer of anything outside the grant.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type {
  ViewerBatchReply,
  ViewerRowUpdate,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  GITHUB_READS,
  githubSourceBudget,
  repositoryBudgetKey,
} from "../../packages/hub/src/program/github-source-budget.ts";
import { createRecoveredFeed } from "../../packages/hub/src/adapters/viewer/recovered-feed.ts";
import {
  BatchAssembly,
  SnapshotAssembly,
} from "../../packages/app/src/viewer-state.ts";
import { laneFor } from "../../packages/hub/src/server/lanes.ts";
import { runWatch } from "../../packages/harness/src/hub/watch.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import {
  ALICE,
  asAlice,
  ask,
  bearer,
  frame,
  hello,
  refused,
  terms,
} from "./hub-viewer-requests.ts";
import {
  cliToken,
  client,
  FORGE,
  HIDDEN,
  ISSUE,
  keepIssue,
  keepPull,
  MINUTE,
  openWork,
  PULL,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

type Snapshot = ViewerSnapshotReply["payload"];
type Batch = ViewerBatchReply["payload"];
const VIEWS = ["work", "merge", "inbox"];
const HOST = "d".repeat(32);
/** A reply that tells nothing and goes on. A reset has no cursor. */
const QUIET = { cursor: expect.any(String), updates: [], removals: [] };

const askSnapshot = (
  hub: TestHub,
  payload: object = {},
  headers: Record<string, string> = asAlice,
) =>
  ask(
    hub,
    "feed",
    "/feed/snapshot",
    headers,
    frame("viewer.snapshot", { views: VIEWS, ...payload }),
  );

const askChanges = (
  hub: TestHub,
  payload: object,
  headers: Record<string, string> = asAlice,
) =>
  ask(hub, "feed", "/feed/changes", headers, frame("viewer.changes", payload));

async function snapshot(hub: TestHub, payload: object = {}) {
  const answer = await askSnapshot(hub, payload);
  expect(answer.status).toBe(200);
  return answer.payload as unknown as Snapshot;
}

async function changes(hub: TestHub, cursor: string, payload: object = {}) {
  const answer = await askChanges(hub, { cursor, ...payload });
  expect(answer.status).toBe(200);
  return answer.payload as unknown as Batch;
}

const ids = (rows: readonly ViewerRowUpdate[]) =>
  rows.map(({ workId }) => workId);

function rowIn(rows: readonly ViewerRowUpdate[], workId: string) {
  const row = rows.find((each) => each.workId === workId);
  assert(row, `${workId} has no row`);
  return row;
}

/** The pull request as the issue's fix, with nothing in the way of a merge. */
const keepFix = (hub: TestHub, atMs: number, baseSha: string) =>
  keepPull(hub, atMs, undefined, {
    closes: [ISSUE],
    facts: { baseSha, unresolvedThreadCount: 0 },
  });

/** The tracker moved an issue to a repository that Alice may not see. */
async function moveAway(
  hub: TestHub,
  atMs: number,
  itemId = "12",
  namespace = "1001",
  verifiedRepositoryId = SECRETS.repositoryId,
) {
  const ref = {
    partition: `tracker:${FORGE}`,
    target: JSON.stringify([namespace, itemId]),
  };
  const moved = await hub.hub.recordTrustedRead({
    captured: hub.hub.captureSourceTarget(ref),
    sourceUpdatedAtMs: atMs,
    coverage: "complete",
    reads: [
      {
        kind: "tracker",
        verifiedRepositoryId,
        observation: {
          sourceInstanceId: FORGE,
          namespace,
          itemId,
          observedAtMs: atMs,
          state: "open",
          title: "Now a secret",
        },
      },
    ],
  });
  expect(moved).toEqual({ ok: true, changed: true });
}

const keyed = (hub: TestHub, atMs: number, workId: string, issueKey: string) =>
  keepIssue(hub, workId, atMs, { issueKey, title: "Fix the widget" });

const ATTEMPT = `INSERT INTO attempt
  VALUES ('work',?,1,?,'boot',1,?,?,NULL,NULL,NULL,?)`;
const EFFECT = `INSERT INTO effect VALUES
  ('work',?,?,1,?,'git.push','{}','digest',1,'escalated','{}',1)`;

/** No operation records a readiness yet, so it is stored as one will be. */
const grantReadiness = (hub: TestHub, untilMs: number) =>
  storeWork(hub, (db) =>
    db.run("UPDATE source_item SET readiness_expires=? WHERE pr_number=7", [
      untilMs,
    ]),
  );

test("a moved base takes readiness from Work and Merge in one batch", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  await keyed(hub, now, ISSUE, "widgets-12");
  await keepFix(hub, now, "b".repeat(40));
  grantReadiness(hub, now + 5 * MINUTE);

  const before = await snapshot(hub);
  expect(ids(before.rows).sort()).toEqual([ISSUE, PULL]);
  expect(rowIn(before.rows, PULL)).toMatchObject({
    url: "https://github.com/sample/widgets/pull/7",
    state: "ready-to-merge",
    mergeReadiness: "ready",
    checking: false,
    readinessExpiresAtMs: now + 5 * MINUTE,
    mergeTarget: { prNumber: 7, baseSha: "b".repeat(40), baseRef: "main" },
    approval: { forgeDecision: "review-required", approvalWait: "unknown" },
    blockerKinds: ["review-needed"],
    linkedIssues: [{ issueKey: "widgets-12", linkSource: "pr-body" }],
  });
  expect(rowIn(before.rows, ISSUE)).toMatchObject({
    issueRef: { namespace: "1001", issueId: "12" },
    linkedPulls: [{ prNumber: 7, baseSha: "b".repeat(40), state: "open" }],
  });

  scratch.advance(1_000);
  await keepFix(hub, now + 1_000, "c".repeat(40));
  const batch = await changes(hub, before.cursor);
  expect(batch.streamSeq).toBeGreaterThan(before.streamSeq);
  expect(batch.batchTotal).toBeUndefined();
  expect(batch.removals).toEqual([]);
  expect(ids(batch.updates).sort()).toEqual([ISSUE, PULL]);
  expect(rowIn(batch.updates, PULL)).toMatchObject({
    state: "checking",
    mergeReadiness: "checking",
    checking: true,
    readinessExpiresAtMs: null,
    mergeTarget: { baseSha: "c".repeat(40) },
  });
  expect(rowIn(batch.updates, ISSUE)).toMatchObject({
    linkedPulls: [{ baseSha: "c".repeat(40) }],
  });

  // The next read from there has nothing new and repeats the sequence.
  assert(batch.cursor);
  expect(await changes(hub, batch.cursor)).toMatchObject({
    streamSeq: batch.streamSeq,
    updates: [],
    removals: [],
  });
  // Readiness also ends by itself, at the time the row names.
  grantReadiness(hub, scratch.clock.now() + 1);
  const ready = await snapshot(hub);
  expect(rowIn(ready.rows, PULL).mergeReadiness).toBe("ready");
  scratch.advance(1);
  expect((await changes(hub, ready.cursor)).updates).toMatchObject([
    { workId: PULL, mergeReadiness: "checking" },
  ]);
  // A request about the work names the revision of its order. The pull request
  // it compares is the one its source told of last.
  storeWork(hub, (db) =>
    db.run(
      "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',41,1,NULL,2,'{}')",
      [PULL],
    ),
  );
  expect(rowIn((await snapshot(hub)).rows, PULL)).toMatchObject({
    evidenceRevision: 41,
    mergeTarget: { evidenceRevision: 3 },
  });
});

test("a pull request that no longer names an issue leaves the issue's row", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  await keepPull(hub, now, undefined, { closes: [ISSUE] });
  const { cursor, rows } = await snapshot(hub);
  expect(rowIn(rows, ISSUE).linkedPulls).toHaveLength(1);
  await keepPull(hub, now + 1, undefined, { closes: [] });
  const { updates } = await changes(hub, cursor);
  expect(rowIn(updates, ISSUE)).not.toHaveProperty("linkedPulls");
});

test("a confirmed conflict leaves Merge and stays in Work", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const merge = await snapshot(hub, { views: ["merge"] });
  expect(ids(merge.rows)).toEqual([PULL]);
  const work = await snapshot(hub);
  // An issue never had a place in Merge, so its change is none there.
  await keepIssue(hub, ISSUE, scratch.clock.now(), { title: "Renamed" });
  expect(await changes(hub, merge.cursor)).toMatchObject(QUIET);
  await keepPull(hub, scratch.clock.now(), undefined, {
    facts: { mergeableState: "dirty", isDraft: true },
  });
  expect(await changes(hub, merge.cursor)).toMatchObject({
    updates: [],
    removals: [PULL],
  });
  const { updates, removals } = await changes(hub, work.cursor);
  expect(removals).toEqual([]);
  expect(rowIn(updates, PULL)).toMatchObject({
    state: "blocked",
    mergeReadiness: "blocked",
    blockerKinds: ["conflict", "review-needed"],
    reason:
      "Still a draft. In conflict with its base branch. Unresolved review threads: 1. Needs a review.",
  });
  // A merged pull request leaves both.
  await keepPull(hub, scratch.clock.now() + 1, undefined, {
    facts: { state: "merged" },
  });
  expect(await changes(hub, work.cursor)).toMatchObject({ removals: [PULL] });
});

test("the pages of a snapshot are of one moment and the feed goes on from it", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  for (const number of [21, 22, 23])
    await keepIssue(hub, `issue:${FORGE}:1001:${number}`, now);
  const first = await snapshot(hub, { limit: 2 });
  expect(first.page).toMatchObject({ hasMore: true, totalEstimate: 5 });
  // Between the pages, one row changes and another is closed.
  await keepIssue(hub, ISSUE, now + 1, { title: "Renamed" });
  await keepIssue(hub, `issue:${FORGE}:1001:23`, now + 1, {
    state: "closed",
    closedAtMs: now,
  });
  const rows = [...first.rows];
  let { nextCursor } = first.page;
  while (nextCursor) {
    const next = await snapshot(hub, { limit: 2, pageCursor: nextCursor });
    expect(next).toMatchObject({
      cursor: first.cursor,
      streamSeq: first.streamSeq,
      page: { watermarkRevision: first.page.watermarkRevision },
    });
    rows.push(...next.rows);
    ({ nextCursor } = next.page);
  }
  expect(ids(rows)).toEqual([
    `issue:${FORGE}:1001:21`,
    `issue:${FORGE}:1001:22`,
    `issue:${FORGE}:1001:23`,
    PULL,
    ISSUE,
  ]);
  expect(rowIn(rows, ISSUE).title).toBe("Fix the widget");
  const batch = await changes(hub, first.cursor);
  expect(batch.removals).toEqual([`issue:${FORGE}:1001:23`]);
  expect(batch.updates).toMatchObject([{ workId: ISSUE, title: "Renamed" }]);

  // A page belongs to its query and to its five minutes, and a viewer's fifth
  // snapshot ends the first.
  const { nextCursor: page } = (await snapshot(hub, { limit: 2 })).page;
  for (let newer = 0; newer < 3; newer++) await snapshot(hub, { limit: 2 });
  expect((await askSnapshot(hub, { limit: 2, pageCursor: page })).status).toBe(
    200,
  );
  await snapshot(hub, { limit: 2 });
  expect(await askSnapshot(hub, { limit: 2, pageCursor: page })).toEqual(
    refused(400, "cursor-invalid"),
  );
  const { nextCursor: newest } = (await snapshot(hub, { limit: 2 })).page;
  for (const other of [{ views: ["merge"] }, { repoFilter: WIDGETS.repoId }])
    expect(
      await askSnapshot(hub, { limit: 2, pageCursor: newest, ...other }),
    ).toEqual(refused(400, "cursor-invalid"));
  scratch.advance(5 * MINUTE);
  expect(await askSnapshot(hub, { limit: 2, pageCursor: newest })).toEqual(
    refused(400, "cursor-invalid"),
  );
});

test("a snapshot that needs pages reads its rows once, to keep them", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  let read = 0;
  const feed = createRecoveredFeed({
    storage: {
      ...hub.hub,
      openWorkItems: (...query) => {
        const found = hub.hub.openWorkItems(...query);
        read += found.items.length;
        return found;
      },
      snapshotWork: (ids, linked, now, max, project) =>
        hub.hub.snapshotWork(ids, linked, now, max, (items, links) => {
          read += items.length;
          project(items, links);
        }),
    },
    repositories: [WIDGETS],
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 0,
    now: scratch.clock.now,
  });
  const reader = {
    repositories: [WIDGETS.repoId],
    capabilities: ["work.read"],
    visibleHostIds: [],
    principalId: "person",
    grantRevision: 1,
    scopeDigest: "scope",
    audience: "app",
  } as never;
  // Health has no rows, and one pull request fits in a page: neither is kept.
  for (const [views, rows] of [
    [["health"], 0],
    [["merge"], 1],
  ] as const) {
    const answer = feed.snapshot({ views: [...views], limit: 1 }, reader);
    assert(answer?.ok, "a page that needs no other was not answered at once");
    expect(answer.value.rows).toHaveLength(rows);
    if (rows === 0) expect(read).toBe(0);
  }
  read = 0;
  const query = { views: ["work" as const], limit: 1 };
  expect(feed.snapshot(query, reader)).toBeUndefined();
  expect(read).toBe(0);
  const kept = await feed.keep(query, reader);
  assert(kept.ok, "the rows were not kept");
  expect(read).toBe(2);
  expect(feed.snapshot(query, reader, kept.value)).toMatchObject({
    ok: true,
    value: { page: { hasMore: true, totalEstimate: 2 } },
  });
  expect(read).toBe(2);
});

test("an item that left a repository ends the copied pages that carry it", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  await keyed(hub, now, ISSUE, "widgets-12");
  await keepFix(hub, now, "b".repeat(40));
  const first = await snapshot(hub, { limit: 1 });
  // The issue now belongs to a repository that the viewer may not see.
  await moveAway(hub, now + 1);
  expect(
    await askSnapshot(hub, { limit: 1, pageCursor: first.page.nextCursor }),
  ).toEqual(refused(400, "cursor-invalid"));
  const batch = await changes(hub, first.cursor);
  expect(batch.removals).toEqual([ISSUE]);
  expect(ids(batch.updates)).toEqual([PULL]);
  expect(batch.updates[0]).not.toHaveProperty("linkedIssues");
  expect(JSON.stringify(batch)).not.toContain("secret");
});

test("nothing outside the grant shows in a snapshot or moves the feed", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  const blocked = `issue:${FORGE}:1001:30`;
  const blocker = (issueId: string, namespace: string) => ({
    trackerInstanceId: FORGE,
    namespace,
    issueId,
    issueKey: `key-${issueId}`,
  });
  await keyed(hub, now, ISSUE, "key-12");
  await keyed(hub, now, HIDDEN, "key-3");
  await keepIssue(hub, blocked, now, { blockedBy: [blocker("12", "1001")] });
  const seen = await snapshot(hub);
  expect(rowIn(seen.rows, blocked).blockedBy).toEqual([blocker("12", "1001")]);

  // A list the source did not give in full is unknown as well.
  await keepIssue(
    hub,
    `issue:${FORGE}:1001:31`,
    now,
    { blockedBy: [blocker("12", "1001")] },
    "partial",
  );
  const partial = rowIn((await snapshot(hub)).rows, `issue:${FORGE}:1001:31`);
  expect(partial).not.toHaveProperty("blockedBy");

  // A blocker the viewer may not see makes the list unknown, not shorter.
  await keepIssue(hub, blocked, now + 1, {
    blockedBy: [blocker("12", "1001"), blocker("3", "1002")],
  });
  const row = rowIn((await changes(hub, seen.cursor)).updates, blocked);
  expect(row).not.toHaveProperty("blockedBy");

  const { cursor } = await snapshot(hub);
  await keepPull(hub, now, undefined, {
    repository: SECRETS,
    facts: { title: "A secret fix" },
  });
  await keepIssue(hub, HIDDEN, now + 1, { title: "Another secret" });
  expect(await changes(hub, cursor)).toMatchObject(QUIET);
  // Nor does a hidden pull request that links to a visible issue, or an item
  // that leaves a repository which the viewer may not see.
  const paged = await snapshot(hub, { limit: 1 });
  await keepPull(hub, now + 1, undefined, {
    repository: SECRETS,
    closes: [ISSUE],
  });
  await keepPull(hub, now + 2, undefined, { repository: SECRETS, closes: [] });
  await moveAway(hub, now + 2, "3", "1002", "9999");
  expect(await changes(hub, cursor)).toMatchObject(QUIET);
  const { nextCursor } = paged.page;
  expect(
    (await askSnapshot(hub, { limit: 1, pageCursor: nextCursor })).status,
  ).toBe(200);
  expect(await snapshot(hub, { repoFilter: SECRETS.repoId })).toMatchObject({
    rows: [],
    page: { totalEstimate: 0, hasMore: false },
  });
});

test("a narrowed grant resets the feed, also while a poll is held", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const narrowed = { ...terms, capabilities: ["work.read"] as const };
  const { cursor, page } = await snapshot(hub, { limit: 1 });
  const poll = changes(hub, cursor, { waitMs: 30_000 });
  await hub.admin.allowViewer({
    ...narrowed,
    repositories: ["sample/secrets"],
  });
  const scopeDigest = (await hello(hub, asAlice)).payload.scopeDigest;
  const reset = {
    cursor: null,
    reset: true,
    updates: [],
    removals: [],
    grantRevision: 2,
    scopeDigest,
    scopeInvalidation: { reason: "grant-narrowed" },
  };
  expect(await poll).toMatchObject(reset);
  expect(await changes(hub, cursor)).toMatchObject(reset);
  expect(
    await askSnapshot(hub, { limit: 1, pageCursor: page.nextCursor }),
  ).toEqual(refused(403, "grant-changed"));

  const held = askChanges(hub, {
    cursor: (await snapshot(hub)).cursor,
    waitMs: 30_000,
  });
  await hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" });
  expect(await held).toEqual(refused(403, "outside-scope"));
});

test("a cursor serves only the viewer and the Hub it was made for", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { cursor } = await snapshot(hub);
  const bytes = Buffer.from(cursor, "base64url");
  expect(bytes.toString("latin1")).not.toContain("serial");
  bytes[40] = (bytes[40] ?? 0) ^ 1;
  const { nextCursor } = (await snapshot(hub, { limit: 1 })).page;
  const invalid = refused(400, "invalid-cursor");
  for (const other of [bytes.toString("base64url"), "nonsense", nextCursor])
    expect(await askChanges(hub, { cursor: other })).toEqual(invalid);
  expect(
    await askChanges(hub, { cursor }, bearer(await cliToken(hub))),
  ).toEqual(invalid);
  expect(await askSnapshot(hub, { pageCursor: cursor })).toEqual(
    refused(400, "cursor-invalid"),
  );

  // A restart keeps the feed, and a restore starts a new one.
  await hub.restart();
  await keepIssue(hub, ISSUE, scratch.clock.now(), { title: "Renamed" });
  expect(ids((await changes(hub, cursor)).updates)).toEqual([ISSUE]);
  await hub.restart(0, "restore");
  expect(await changes(hub, cursor)).toMatchObject({
    reset: true,
    updates: [],
    scopeInvalidation: { reason: "cursor-expired" },
  });
});

test("a decision that only the recovery log has reaches the feed at the next start", async () => {
  using scratch = enrollmentScratch();
  let cut = false;
  await using hub = await openWork(scratch, {
    wrapLog: (log) =>
      new Proxy(log, {
        get(target, name: keyof typeof log) {
          if (name !== "append") return Reflect.get(target, name).bind(target);
          return async (entry: Parameters<typeof log.append>[0]) => {
            const appended = await target.append(entry);
            return cut ? { ok: false, code: "unavailable" } : appended;
          };
        },
      }),
  });
  const { cursor } = await snapshot(hub);
  cut = true;
  await expect(
    keepIssue(hub, ISSUE, scratch.clock.now(), { title: "Renamed" }),
  ).rejects.toThrow();
  cut = false;
  await hub.restart();
  expect((await changes(hub, cursor)).updates).toMatchObject([
    { workId: ISSUE, title: "Renamed" },
  ]);
});

test("the feed shows nothing once the Hub cannot prove that it still decides", async () => {
  using scratch = enrollmentScratch();
  let fence: (() => Promise<unknown>) | undefined;
  await using hub = await openWork(scratch, {
    wrapLog: (log) =>
      new Proxy(log, {
        get: (target, name: keyof typeof log) =>
          name === "withCurrentFence" && fence
            ? fence
            : Reflect.get(target, name).bind(target),
      }),
  });
  const { cursor } = await snapshot(hub);

  // What changes during the proof still counts in the reply.
  const during = async <T>(
    ask: () => Promise<T>,
    change: () => Promise<void>,
  ) => {
    const proof = Promise.withResolvers<unknown>();
    const asked = Promise.withResolvers<void>();
    fence = () => {
      asked.resolve();
      return proof.promise;
    };
    const reply = ask();
    await asked.promise;
    fence = undefined;
    await change();
    proof.resolve({ ok: true, value: true });
    return await reply;
  };
  await keepIssue(hub, ISSUE, scratch.clock.now(), { title: "Renamed" });
  // A held poll gives the parts of its answer for the cursor it was sent, also
  // when it looked past changes of others meanwhile.
  const { cursor: early } = await snapshot(hub);
  const large = await during(
    async () => {
      const poll = changes(hub, early, { waitMs: 30_000 });
      await hello(hub, asAlice);
      await keepIssue(hub, HIDDEN, scratch.clock.now(), { title: "Hidden" });
      await hello(hub, asAlice);
      await keepIssue(hub, ISSUE, scratch.clock.now() + 1);
      return await poll;
    },
    async () => {
      for (let number = 1_000; number < 1_200; number++)
        await keepIssue(
          hub,
          `issue:${FORGE}:1001:${number}`,
          scratch.clock.now(),
        );
    },
  );
  expect(large).toMatchObject({ batchPart: 1, batchTotal: 2 });
  const { batchId } = large;
  expect(
    (await changes(hub, early, { batchId, partIndex: 2 })).updates,
  ).toHaveLength(1);
  const { cursor: later } = await snapshot(hub, { limit: 1 });
  expect(
    await during(
      () => changes(hub, later),
      () => moveAway(hub, scratch.clock.now() + 2),
    ),
  ).toMatchObject({ updates: [], removals: [ISSUE] });
  expect(
    await during(
      () => changes(hub, cursor),
      async () => {
        const repositories = ["sample/secrets"];
        await hub.admin.allowViewer({ ...terms, repositories });
      },
    ),
  ).toMatchObject({ reset: true, updates: [] });

  const paused = refused(503, "recovery-paused");
  const poll = askChanges(hub, {
    cursor: (await snapshot(hub)).cursor,
    waitMs: 30_000,
  });
  await hello(hub, asAlice);
  fence = async () => ({ ok: false, code: "unavailable" });
  await keepIssue(hub, HIDDEN, scratch.clock.now() + 1, { title: "Renamed" });
  expect(await poll).toEqual(paused);
  expect(await askSnapshot(hub)).toEqual(paused);
});

test("a held poll answers a visible change at once, and a lease that ran out", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { cursor } = await snapshot(hub);
  const poll = changes(hub, cursor, { waitMs: 30_000 });
  await keepIssue(hub, HIDDEN, scratch.clock.now(), { title: "Hidden" });
  const settled = await Promise.race([poll, hello(hub, asAlice)]);
  expect(settled).toMatchObject({ status: 200 });
  await keepIssue(hub, ISSUE, scratch.clock.now(), { title: "Renamed" });
  const batch = await poll;
  expect(batch.updates).toMatchObject([{ workId: ISSUE, title: "Renamed" }]);

  const until = scratch.clock.now() + MINUTE;
  storeWork(hub, (db) =>
    db.run(ATTEMPT, [ISSUE, HOST, "lease-1", until, scratch.clock.now()]),
  );
  const running = await snapshot(hub);
  expect(rowIn(running.rows, ISSUE).state).toBe("running");
  scratch.advance(MINUTE);
  expect((await changes(hub, running.cursor)).updates).toMatchObject([
    { workId: ISSUE, state: "checking" },
  ]);
});

test("a held poll builds the Inbox once when a visible decision wakes it", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { cursor } = await snapshot(hub);
  const original = hub.hub.readViewer;
  const held = Promise.withResolvers<void>();
  let builds = 0;
  hub.hub.readViewer = (now, run, signal) =>
    original(
      now,
      (view, turn) =>
        run(
          {
            ...view,
            inboxCandidateWorkIds: (...args) => {
              builds++;
              held.resolve();
              return view.inboxCandidateWorkIds(...args);
            },
          },
          turn,
        ),
      signal,
    );
  const poll = changes(hub, cursor, { waitMs: 30_000 });
  await held.promise;
  expect(builds).toBe(1);
  await keepIssue(hub, ISSUE, scratch.clock.now(), { title: "Renamed" });
  expect((await poll).updates).toMatchObject([
    { workId: ISSUE, title: "Renamed" },
  ]);
  expect(builds).toBe(2);
});

test("a Hub that stops refuses held polls instead of confirming old rows", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { cursor } = await snapshot(hub);
  // A viewer may hold eight polls, so the one refused shows that the rest are held.
  const polls = Array.from({ length: 9 }, () =>
    askChanges(hub, { cursor, waitMs: 30_000 }),
  );
  expect((await Promise.race(polls)).status).toBe(429);
  hub.feed[Symbol.dispose]();
  const answers = await Promise.all(polls);
  const held = answers.filter(({ status }) => status !== 429);
  expect(held.map(({ status }) => status)).toEqual(Array(8).fill(503));
  for (const answer of held)
    expect(answer).toEqual(refused(503, "recovery-paused"));
  expect(await askSnapshot(hub)).toEqual(refused(503, "recovery-paused"));
});

test("stopping the Hub cancels a held poll while it is reading", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { cursor } = await snapshot(hub);
  const original = hub.hub.readViewer;
  const entered = Promise.withResolvers<void>();
  let cancelled = false;
  hub.hub.readViewer = async (now, run, signal) => {
    const stop = Promise.withResolvers<void>();
    const cancel = () => {
      cancelled = true;
      stop.resolve();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    entered.resolve();
    try {
      await Promise.race([stop.promise, Bun.sleep(150)]);
      return await original(now, run, signal);
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  };
  const poll = askChanges(hub, { cursor, waitMs: 30_000 });
  await entered.promise;
  hub.feed[Symbol.dispose]();
  expect(await poll).toEqual(refused(503, "recovery-paused"));
  expect(cancelled).toBe(true);
});

test("a held poll takes no place that a host's request needs", () => {
  expect(laneFor("feed", "/feed/changes", false)).toBe("viewer");
  expect(laneFor("auth", "/feed/changes", false)).toBe("viewer");
  expect(laneFor("host", "/v1/host/status", false)).toBe("normal");
});

test("a large change comes in parts of one moment and survives a restart between them", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const start = await snapshot(hub);
  const { cursor, streamSeq } = start;
  const all = Array.from(
    { length: 201 },
    (_, index) => `issue:${FORGE}:1001:${1_000 + index}`,
  );
  for (const workId of all) await keepIssue(hub, workId, scratch.clock.now());
  const first = await changes(hub, cursor);
  expect(first).toMatchObject({ cursor: null, batchPart: 1, batchTotal: 2 });
  expect(first.updates).toHaveLength(200);
  expect(first.streamSeq).toBeGreaterThan(streamSeq);
  assert(first.batchId);
  const part = { batchId: first.batchId, partIndex: 2 };
  await keepIssue(hub, all[200] ?? "", scratch.clock.now(), { title: "Later" });
  const second = await changes(hub, cursor, part);
  expect(second).toMatchObject({ batchPart: 2, batchId: first.batchId });
  expect(second.streamSeq).toBe(first.streamSeq + 1);
  expect(second.updates).toMatchObject([{ title: "Issue 1200" }]);
  // Relay's own client puts the parts together, or refuses their numbering.
  const base = new SnapshotAssembly().add(start);
  assert(typeof base === "object");
  const assembly = new BatchAssembly(base);
  expect(assembly.add(first)).toEqual(part);
  const view = assembly.add(second);
  assert("rows" in view);
  expect([...view.rows.keys()].sort()).toEqual([...all, ISSUE, PULL].sort());
  assert(second.cursor);
  expect((await changes(hub, second.cursor)).updates).toMatchObject([
    { title: "Later" },
  ]);

  await hub.restart();
  expect(await askChanges(hub, { cursor, ...part })).toEqual(
    refused(503, "hub-busy"),
  );
  const gone = refused(503, "hub-busy");
  const secondOf = ({ batchId }: Batch) =>
    askChanges(hub, { cursor, batchId, partIndex: 2 });
  const again = await changes(hub, cursor);
  const rest = (await secondOf(again)).payload as unknown as Batch;
  expect(ids([...again.updates, ...rest.updates]).sort()).toEqual(all);
  scratch.advance(MINUTE);
  expect(await secondOf(again)).toEqual(gone);

  // No part may still show an issue that moved out of the viewer's sight.
  const early = await changes(hub, cursor);
  await moveAway(hub, scratch.clock.now() + 1, "1200");
  expect(await secondOf(early)).toEqual(gone);

  // A viewer's newest four batches are held.
  const batches: Batch[] = [];
  for (let next = 0; next < 4; next++) batches.push(await changes(hub, cursor));
  const [oldest = first, ...newer] = batches;
  expect((await secondOf(oldest)).status).toBe(200);
  await changes(hub, cursor);
  expect(await secondOf(oldest)).toEqual(gone);
  const [kept = first] = newer;
  expect((await secondOf(kept)).status).toBe(200);
  // Nor is a part sent once the feed cannot tell what moved since.
  storeWork(hub, (db) =>
    db.run("UPDATE recovery_position SET serial=serial+20001"),
  );
  expect(await secondOf(kept)).toEqual(gone);
});

test("a cursor the feed no longer reaches back to asks for a new snapshot", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { cursor } = await snapshot(hub);
  const expired = {
    cursor: null,
    reset: true,
    scopeInvalidation: { reason: "cursor-expired" },
  };
  await keepIssue(hub, ISSUE, scratch.clock.now(), { title: "Renamed" });
  // Much change that the viewer may not see does not end the cursor.
  const ended = (repositoryId: string) =>
    storeWork(hub, (db) => {
      const ids = Array.from({ length: 2_001 }, (_, index) => [
        `issue:${FORGE}:1001:${5_000 + index}`,
        repositoryId,
      ]);
      db.run(
        `UPDATE stream_delta SET delta=? WHERE stream_seq=
          (SELECT MAX(stream_seq) FROM stream_delta)`,
        [
          JSON.stringify({
            ...{ items: ids.map(([id]) => id), work: [], targets: [] },
            ...{ left: Object.fromEntries(ids), unlinked: {} },
          }),
        ],
      );
    });
  ended(SECRETS.repositoryId);
  expect(await changes(hub, cursor)).toMatchObject(QUIET);
  ended(WIDGETS.repositoryId);
  expect(await changes(hub, cursor)).toMatchObject(expired);
  const later = await snapshot(hub);
  storeWork(hub, (db) =>
    db.run("UPDATE recovery_position SET serial=serial+20001"),
  );
  expect(await changes(hub, later.cursor)).toMatchObject(expired);
});

test("the installed watch client follows the feed across a change", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  await using hub = await openWork(scratch);
  const records: { kind: string; payload: { rows?: object[] } }[] = [];
  const stop = new AbortController();
  const seen = Promise.withResolvers<void>();
  const watch = runWatch(
    client(hub, await cliToken(hub)),
    { repo: "sample/widgets" } as Parameters<typeof runWatch>[1],
    stop.signal,
    async (text) => {
      for (const line of text.trim().split("\n"))
        records.push(JSON.parse(line) as (typeof records)[number]);
      if (records.length === 1)
        await keepIssue(hub, ISSUE, scratch.clock.now(), { title: "Renamed" });
      else seen.resolve();
    },
  );
  await Promise.race([watch, seen.promise]);
  stop.abort();
  expect(await watch).toBeUndefined();
  expect(records).toMatchObject([
    { kind: "watch.snapshot", payload: { complete: true } },
    {
      kind: "watch.batch",
      payload: { updates: [{ workId: ISSUE, title: "Renamed" }] },
    },
  ]);
  expect(records[0]?.payload.rows).toHaveLength(2);
});

test("health counts only what the viewer may know, and too many rows are refused", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { health } = await snapshot(hub, { views: ["health"] });
  expect(health).toEqual({
    quarantineActive: false,
    activeHosts: 0,
    degradedSources: [],
    escalatedEffects: 0,
  });
  storeWork(hub, (db) => {
    db.run("UPDATE instance_root SET quarantine_until=?", [
      scratch.clock.now() + MINUTE,
    ]);
    for (const [index, workId] of [ISSUE, HIDDEN].entries()) {
      db.run(ATTEMPT, [workId, HOST, `lease-${index}`, 1, 1]);
      db.run(EFFECT, [`r-${index}`, workId, String(index).repeat(32)]);
    }
  });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
  });
  expect((await snapshot(hub, { views: ["health"] })).health).toMatchObject({
    quarantineActive: true,
    escalatedEffects: 1,
  });
  expect((await snapshot(hub)).health).toEqual(health);

  const feed = createRecoveredFeed({
    storage: {
      ...hub.hub,
      openWorkItems: () => ({ items: [], total: 10_001, revision: 1 }),
    },
    repositories: [WIDGETS],
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 0,
    now: scratch.clock.now,
  });
  expect(
    await feed.snapshot({ views: ["work"] }, {
      repositories: ["sample/widgets"],
      capabilities: [],
    } as never),
  ).toMatchObject({ ok: false, code: "hub-busy" });
});

for (const limit of [1, 200]) {
  test(`the first snapshot page retains its health summary across a decision with limit ${limit}`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    await hub.admin.allowViewer({
      ...terms,
      capabilities: ["work.read", "health.read"],
    });
    const original = hub.hub.readViewer;
    hub.hub.readViewer = (now, run, signal) =>
      original(
        now,
        (view, turn) => {
          storeWork(hub, (db) => {
            db.run("UPDATE instance_root SET quarantine_until=?", [
              scratch.clock.now() + MINUTE,
            ]);
          });
          return run(view, turn);
        },
        signal,
      );
    const query = { views: ["work", "health"], limit };
    expect((await snapshot(hub, query)).health.quarantineActive).toBe(false);
    expect((await snapshot(hub, query)).health.quarantineActive).toBe(true);
  });
}

test("the live feed carries a newly exhausted GitHub budget and its recovery", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const retryAtMs = scratch.clock.now() + MINUTE;
  const ownerId = "7";
  const { repositoryId } = WIDGETS;
  const budget = githubSourceBudget(
    {
      registries: [],
      checkpointKeys: [],
      github: {
        callsPerHour: 10,
        webhookSecretFiles: [],
        owners: [{ ownerId, tokenFile: "/token" }],
        repositories: [
          { ownerId, owner: "sample", name: "widgets", repositoryId },
        ],
      },
    },
    scratch.clock.now,
  );
  const wait = {
    ownerId,
    repositoryId,
    activity: "background",
    resource: "hub",
    used: 7,
    limit: 7,
    retryAtMs,
  } as const;
  const feed = createRecoveredFeed({
    storage: hub.hub,
    repositories: [WIDGETS],
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 0,
    now: scratch.clock.now,
    budgetHealth: budget.health,
  });
  const access = {
    instanceId: "test-hub",
    audience: "browser",
    principalId: "alice",
    principalKind: "human",
    repositories: [WIDGETS.repoId],
    capabilities: ["work.read", "health.read"],
    grantExpiresAtMs: retryAtMs + MINUTE,
    grantRevision: 1,
    scopeDigest: "a".repeat(64),
    fleetScope: "owned",
    teamIds: [],
    visibleHostIds: [],
  } as const;
  const first = feed.snapshot({ views: ["health"] }, access);
  assert(first?.ok);
  budget.exhausted({
    source: repositoryBudgetKey(`${GITHUB_READS}.${ownerId}`, repositoryId),
    retryAtMs,
  });
  const next = feed.changes({ cursor: first.value.cursor }, access);
  assert(next.ok);
  expect(next.value.healthDelta?.sourceBudgetWaits).toEqual([wait]);
  expect(next.value.streamSeq).toBeGreaterThan(first.value.streamSeq);
  assert(next.value.cursor);
  scratch.advance(MINUTE);
  const recovered = feed.changes({ cursor: next.value.cursor }, access);
  assert(recovered.ok);
  expect(recovered.value.healthDelta).toBeDefined();
  expect(recovered.value.healthDelta?.sourceBudgetWaits).toBeUndefined();
});
