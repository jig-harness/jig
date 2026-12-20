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

/** The tracker moved an issue to the repository that Alice may not see. */
async function moveToSecrets(hub: TestHub, itemId: string, atMs: number) {
  const ref = {
    partition: `tracker:${FORGE}`,
    target: JSON.stringify(["1001", itemId]),
  };
  const moved = await hub.hub.recordTrustedRead({
    captured: hub.hub.captureSourceTarget(ref),
    sourceUpdatedAtMs: atMs,
    coverage: "complete",
    reads: [
      {
        kind: "tracker",
        verifiedRepositoryId: SECRETS.repositoryId,
        observation: {
          sourceInstanceId: FORGE,
          namespace: "1001",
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
  scratch.advance(1);
  expect(rowIn((await snapshot(hub)).rows, PULL).mergeReadiness).toBe(
    "checking",
  );
});

test("a confirmed conflict leaves Merge and stays in Work", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const merge = await snapshot(hub, { views: ["merge"] });
  expect(ids(merge.rows)).toEqual([PULL]);
  const work = await snapshot(hub);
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

test("an item that left a repository ends the copied pages that carry it", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  await keyed(hub, now, ISSUE, "widgets-12");
  await keepFix(hub, now, "b".repeat(40));
  const first = await snapshot(hub, { limit: 1 });
  // The issue now belongs to a repository that the viewer may not see.
  await moveToSecrets(hub, "12", now + 1);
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

  // A blocker the viewer may not see makes the list unknown, not shorter.
  await keepIssue(hub, blocked, now + 1, {
    blockedBy: [blocker("12", "1001"), blocker("3", "1002")],
  });
  const [row] = (await changes(hub, seen.cursor)).updates;
  expect(row).toMatchObject({ workId: blocked });
  expect(row).not.toHaveProperty("blockedBy");

  const { cursor } = await snapshot(hub);
  await keepPull(hub, now, undefined, {
    repository: SECRETS,
    facts: { title: "A secret fix" },
  });
  await keepIssue(hub, HIDDEN, now + 1, { title: "Another secret" });
  expect(await changes(hub, cursor)).toMatchObject({
    updates: [],
    removals: [],
  });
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

  // A grant that changes during the proof still ends what was read before it.
  const proof = Promise.withResolvers<unknown>();
  const asked = Promise.withResolvers<void>();
  fence = () => {
    asked.resolve();
    return proof.promise;
  };
  const reply = changes(hub, cursor);
  await asked.promise;
  fence = undefined;
  await hub.admin.allowViewer({ ...terms, repositories: ["sample/secrets"] });
  proof.resolve({ ok: true, value: true });
  expect(await reply).toMatchObject({ reset: true, updates: [] });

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

test("a Hub that stops answers its held polls first", async () => {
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
  const held = answers.filter(({ status }) => status === 200);
  expect(held).toHaveLength(8);
  for (const { payload } of held)
    expect(payload).toMatchObject({ updates: [], removals: [] });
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
  await moveToSecrets(hub, "1200", scratch.clock.now() + 1);
  expect(await secondOf(early)).toEqual(gone);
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
  const items = Array.from({ length: 2_001 }, (_, index) => `item-${index}`);
  const entry = { items, work: [], targets: [], left: {} };
  storeWork(hub, (db) =>
    db.run(
      `UPDATE stream_delta SET delta=? WHERE stream_seq=
        (SELECT MAX(stream_seq) FROM stream_delta)`,
      [JSON.stringify(entry)],
    ),
  );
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
      openWorkItems: () => ({ items: [], total: 2_001, revision: 1 }),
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
