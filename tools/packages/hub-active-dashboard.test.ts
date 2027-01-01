import { expect, test } from "bun:test";
import type {
  ViewerBatchReply,
  ViewerRowUpdate,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { trackerPartition } from "../../packages/hub/src/storage/records.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { BASE, EVIDENCE } from "./hub-merge-fixture.ts";
import { asAlice, ask, frame, hello, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  ISSUE,
  keepIssue,
  keepPull,
  openWork,
  PULL,
  SECRETS,
  storeWork,
} from "./hub-work-fixture.ts";

type Snapshot = ViewerSnapshotReply["payload"];
type Batch = ViewerBatchReply["payload"];
const views = ["work", "merge", "inbox", "health"];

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
    frame("viewer.snapshot", { views, ...payload }),
  );

const askChanges = (
  hub: TestHub,
  payload: object,
  headers: Record<string, string> = asAlice,
) =>
  ask(hub, "feed", "/feed/changes", headers, frame("viewer.changes", payload));

const ids = (rows: readonly ViewerRowUpdate[]) =>
  rows.map(({ workId }) => workId);

test("the browser can ask for repository choices even without active rows", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const repositories = [...terms.repositories, "sample/backlog"];
  await hub.admin.allowViewer({ ...terms, repositories });
  const legacy = await hello(hub, asAlice);
  expect(legacy.status).toBe(200);
  expect(legacy.payload).not.toHaveProperty("repositories");
  const active = await hello(hub, { ...asAlice, "x-jig-active-work": "1" });
  expect(active.status).toBe(200);
  expect(active.payload).toMatchObject({
    repositories: expect.arrayContaining(repositories),
  });
});

test("the compact hello names every account of a full grant", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const workIdentities = Array.from({ length: 31 }, (_, i) => ({
    source: "linear.com",
    id: `person-${i}`,
  }));
  await hub.admin.allowViewer({
    ...terms,
    workIdentities,
    forgeLogin: "alice",
  });
  const identity = await hello(hub, {
    ...asAlice,
    "x-jig-work-identity": "1",
    "x-jig-active-work": "1",
  });
  expect(identity.status).toBe(200);
  expect(identity.payload).toMatchObject({
    workIdentities: [...workIdentities, { source: FORGE, id: "alice" }],
    repositories: terms.repositories,
  });
});

test("the active dashboard skips backlog and follows work entering and leaving the roster", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const active = { ...asAlice, "x-jig-active-work": "1" };
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: FORGE, id: "alice" }],
  });
  const first = await askSnapshot(hub, { limit: 200 }, active);
  expect(first.status).toBe(200);
  const compact = first.payload as unknown as Snapshot;
  expect(ids(compact.rows)).toEqual([PULL]);
  expect(compact.page.hasMore).toBe(false);
  expect(
    ids(((await askSnapshot(hub)).payload as unknown as Snapshot).rows),
  ).toContain(ISSUE);

  scratch.advance(1);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    assignee: "alice",
    workflowState: "in-progress",
  });
  const claimed = await askChanges(
    hub,
    { cursor: compact.cursor, waitMs: 0 },
    active,
  );
  expect(claimed.status).toBe(200);
  const trackerOnly = claimed.payload as unknown as Batch;
  expect(ids(trackerOnly.updates)).not.toContain(ISSUE);

  scratch.advance(1);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    assignee: "alice",
    workflowState: "queued",
  });
  const entered = await askChanges(hub, { cursor: trackerOnly.cursor }, active);
  expect(entered.status).toBe(200);
  const batch = entered.payload as unknown as Batch;
  expect(ids(batch.updates)).toContain(ISSUE);
  expect(batch.cursor).toBeString();

  scratch.advance(1);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    assignee: null,
    workflowState: "queued",
  });
  const left = await askChanges(hub, { cursor: batch.cursor }, active);
  expect(left.status).toBe(200);
  expect((left.payload as unknown as Batch).removals).toContain(ISSUE);
  const older = await askChanges(hub, { cursor: compact.cursor });
  expect((older.payload as unknown as Batch).reset).toBe(true);
});

test("active pages keep the same compact watch cursor over a large backlog", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: "linear", id: "reader" }],
  });
  storeWork(hub, (db) => {
    db.run(`WITH RECURSIVE issues(n) AS (
        VALUES(1) UNION ALL SELECT n+1 FROM issues WHERE n<4500
      )
      INSERT INTO source_item (p,item,source_kind,source_state,repo,issue_key,
        family_revision,evidence_rev,title,workflow,assignee,assignee_id,presence)
      SELECT 'tracker:linear', json_array('team', 'id-'||n), 'issue', 'open',
        '1001', 'TEST-'||n, '{}', n, 'Issue '||n,
        CASE WHEN n<=201 THEN 'queued' ELSE 'backlogged' END,
        CASE WHEN n<=201 THEN 'Reader' ELSE NULL END,
        CASE WHEN n<=201 THEN 'reader' ELSE NULL END, '{}' FROM issues`);
  });
  const active = { ...asAlice, "x-jig-active-work": "1" };
  const first = await askSnapshot(hub, { limit: 200 }, active);
  expect(first.status).toBe(200);
  const firstPage = first.payload as unknown as Snapshot;
  expect(firstPage.rows).toHaveLength(200);
  expect(firstPage.page.hasMore).toBe(true);
  expect(firstPage.page.totalEstimate).toBe(202);
  const later = { limit: 200, pageCursor: firstPage.page.nextCursor };
  expect((await askSnapshot(hub, later)).status).toBe(400);
  const last = await askSnapshot(hub, later, active);
  expect(last.status).toBe(200);
  const lastPage = last.payload as unknown as Snapshot;
  expect(lastPage.rows).toHaveLength(2);
  expect(lastPage.page.hasMore).toBe(false);
  const watch = await askChanges(hub, { cursor: lastPage.cursor }, active);
  expect(watch.status).toBe(200);
  expect(watch.payload).toMatchObject({ updates: [], removals: [] });
});

test("a restart keeps an active cursor only when the roster still matches", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const active = { ...asAlice, "x-jig-active-work": "1" };
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: FORGE, id: "alice" }],
  });
  const first = await askSnapshot(hub, {}, active);
  expect(first.status).toBe(200);
  const { cursor } = first.payload as unknown as Snapshot;

  scratch.advance(1);
  await keepPull(hub, scratch.clock.now(), undefined, {
    facts: { title: "Revised pull request" },
  });
  await hub.restart();
  const resumed = await askChanges(hub, { cursor }, active);
  expect(resumed.status).toBe(200);
  const batch = resumed.payload as unknown as Batch;
  expect(batch.updates).toMatchObject([
    { workId: PULL, title: "Revised pull request" },
  ]);
  expect(batch.removals).toEqual([]);

  scratch.advance(1);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    assignee: "alice",
    workflowState: "queued",
  });
  await hub.restart();
  const reset = await askChanges(hub, { cursor: batch.cursor }, active);
  expect(reset.payload).toMatchObject({ reset: true, updates: [] });
  const refreshed = await askSnapshot(hub, {}, active);
  expect(ids((refreshed.payload as unknown as Snapshot).rows)).toContain(ISSUE);
});

test("the roster uses the viewer's configured forge login for its repository owner", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const own = "issue:github.com:1001:13";
  await hub.admin.allowViewer({ ...terms, forgeLogins: { sample: "alice" } });
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    assignee: "bob",
    workflowState: "queued",
  });
  await keepIssue(hub, own, scratch.clock.now(), {
    assignee: "Alice",
    workflowState: "queued",
  });
  const result = await askSnapshot(
    hub,
    {},
    { ...asAlice, "x-jig-active-work": "1" },
  );
  expect(result.status).toBe(200);
  expect(ids((result.payload as unknown as Snapshot).rows)).toEqual(
    expect.arrayContaining([own, PULL]),
  );
  expect(ids((result.payload as unknown as Snapshot).rows)).not.toContain(
    ISSUE,
  );
});

test("the active snapshot keeps decisions about work outside the viewer's Work groups", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: FORGE, id: "alice" }],
  });
  await keepIssue(hub, ISSUE, now, {
    assignee: "bob",
    workflowState: "backlogged",
  });
  storeWork(hub, (db) => {
    db.run(
      "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',1,1,NULL,0,'{}')",
      [ISSUE],
    );
    db.run(
      "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'ended',?,NULL,NULL,'failed',?)",
      [ISSUE, "a".repeat(32), now + 60_000, now - 60_000],
    );
  });
  const active = { ...asAlice, "x-jig-active-work": "1" };
  const withoutInbox = await askSnapshot(hub, { views: ["work"] }, active);
  expect(ids((withoutInbox.payload as unknown as Snapshot).rows)).toContain(
    ISSUE,
  );
  expect((withoutInbox.payload as unknown as Snapshot).inbox).toEqual([]);
  const withInbox = await askSnapshot(hub, {}, active);
  const snapshot = withInbox.payload as unknown as Snapshot;
  expect(ids(snapshot.rows)).toContain(ISSUE);
  expect(snapshot.inbox).toContainEqual(
    expect.objectContaining({ workId: ISSUE, category: "budget-exhausted" }),
  );
});

for (const [source, id, reassigned] of [
  ["linear-work", "linear-mine", "linear-other"],
  [FORGE, "alice", "other"],
] as const) {
  test(`the scoped roster removes an issue reassigned with the same display name (${source})`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const headers = {
      ...asAlice,
      "x-jig-active-work": "1",
      "x-jig-work-identity": "1",
    };
    await hub.hub.addPartition(trackerPartition(source));
    await hub.admin.allowViewer({ ...terms, workIdentities: [{ source, id }] });
    const issue = `issue:${source}:1001:88`;
    const fact = {
      sourceInstanceId: source,
      assignee: "shown",
      workflowState: "queued" as const,
    };
    const ownership = (account: string) =>
      source === FORGE
        ? { assignees: ["shown", account] }
        : { assigneeId: account };
    await keepIssue(hub, issue, scratch.clock.now(), {
      ...fact,
      ...ownership(id),
    });
    const before = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      headers,
      frame("viewer.snapshot", { views: ["work"], limit: 200 }),
    );
    expect(before.status).toBe(200);
    const snapshot = before.payload as unknown as Snapshot;
    expect(snapshot.rows.some(({ workId }) => workId === issue)).toBe(true);
    scratch.advance(1);
    await keepIssue(hub, issue, scratch.clock.now(), {
      ...fact,
      ...ownership(reassigned),
    });
    const after = await ask(
      hub,
      "feed",
      "/feed/changes",
      headers,
      frame("viewer.changes", { cursor: snapshot.cursor }),
    );
    expect(after.status).toBe(200);
    const batch = after.payload as unknown as Batch;
    expect(batch.removals).toContain(issue);
    expect(batch.updates.some(({ workId }) => workId === issue)).toBe(false);
    const assigned = snapshot.rows.find(({ workId }) => workId === issue);
    if (source === FORGE) {
      expect(assigned?.assignees?.toSorted()).toEqual([id, "shown"].sort());
    } else {
      expect(assigned?.assigneeId).toBe(id);
    }
  });
}

test("a GitHub issue leaves the active roster when Alice is replaced by two people", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: FORGE, id: "alice" }],
  });
  const headers = {
    ...asAlice,
    "x-jig-active-work": "1",
    "x-jig-work-identity": "1",
  };
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    assignee: "alice",
    workflowState: "queued",
  });
  const first = (await askSnapshot(hub, {}, headers))
    .payload as unknown as Snapshot;
  expect(ids(first.rows)).toContain(ISSUE);
  scratch.advance(1);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    assignees: ["bob", "carol"],
    workflowState: "queued",
  });
  const next = (await askChanges(hub, { cursor: first.cursor }, headers))
    .payload as unknown as Batch;
  expect(next.removals).toContain(ISSUE);
  expect(
    ids(
      ((await askSnapshot(hub, {}, headers)).payload as unknown as Snapshot)
        .rows,
    ),
  ).not.toContain(ISSUE);
});

const flags = [false, true];
const reviewTable = (["name", "team", "none"] as const).flatMap((review) =>
  flags.flatMap((conflict) =>
    flags.flatMap((draft) =>
      flags.flatMap((byJig) =>
        flags.map((answered) => ({ review, conflict, draft, byJig, answered })),
      ),
    ),
  ),
);
const pullId = (prNumber: number) => `pull:${FORGE}:1001:${prNumber}`;

/** Reviews that are asked for, and ready ones once the review was given. */
async function keepReviewed(
  hub: TestHub,
  at: number,
  prNumber: number,
  { review, conflict, draft, answered }: (typeof reviewTable)[number],
  repository?: typeof SECRETS,
) {
  const headSha = prNumber.toString(16).padStart(40, "0");
  const asked = { name: ["alice-github"], team: ["sample/people"], none: [] };
  await keepPull(
    hub,
    at,
    { coverage: "complete", events: [] },
    {
      ...(repository ? { repository } : {}),
      readiness: {
        policy: {
          revision: BASE,
          requiredChecks: [],
          reviewerApp: null,
          reviewerPattern: null,
          reviewWitness: null,
          holdLabels: ["jig:hold"],
        },
        fingerprint: EVIDENCE,
        points: [],
        checks: [],
        mergeable: conflict ? "CONFLICTING" : "MERGEABLE",
        mergeState: conflict ? "DIRTY" : "CLEAN",
        threadsComplete: true,
        reviewedHead: true,
      },
      facts: {
        title: `Change ${prNumber}`,
        prNumber,
        headSha,
        isDraft: draft,
        mergeableState: conflict ? "dirty" : "clean",
        unresolvedThreadCount: 0,
        pullLabels: [],
        requestedReviewers: answered ? [] : asked[review],
        approvalEvidence: {
          baseRef: "main",
          coverage: "complete",
          events: [],
          forgeDecision: answered ? "none" : "review-required",
        },
      },
    },
  );
}

/** What the live feed gives the Inbox to count: the rows that name Alice for a
 * review, and the ready ones. */
async function counted(hub: TestHub) {
  const headers = {
    ...asAlice,
    "x-jig-active-work": "1",
    "x-jig-work-identity": "1",
  };
  const rows: ViewerRowUpdate[] = [];
  let first: Snapshot | undefined;
  let last: Snapshot | undefined;
  do {
    const cursor = last?.page.nextCursor;
    const answer = await askSnapshot(
      hub,
      { limit: 10, ...(cursor ? { pageCursor: cursor } : {}) },
      headers,
    );
    expect(answer.status).toBe(200);
    last = answer.payload as unknown as Snapshot;
    first ??= last;
    rows.push(...last.rows);
  } while (last.page.hasMore);
  const waiting = rows.filter(
    ({ isDraft, mergeReadiness, requestedReviewers }) =>
      !isDraft &&
      (mergeReadiness === "ready" ||
        requestedReviewers?.includes("alice-github")),
  );
  return {
    rows: ids(rows),
    cards: first.inbox.map(({ workId }) => workId),
    waiting: ids(waiting).toSorted(),
    cursor: last.cursor,
    headers,
  };
}

test("the live feed holds every review asked by name and every ready merge", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "work.merge"],
    forgeLogin: "alice-github",
  });
  const at = scratch.clock.now();
  const table = reviewTable.map((one, i) => ({ ...one, prNumber: 100 + i }));
  storeWork(hub, (db) => {
    // Leave the checkpoint to the Hub.
    db.exec("PRAGMA wal_autocheckpoint=0");
    for (const { prNumber } of table.filter(({ byJig }) => byJig)) {
      const issue = `issue:${FORGE}:1001:${prNumber + 1000}`;
      db.run(
        "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,?,2,NULL,NULL,'published',1)",
        [issue, "d".repeat(32), `lease-${prNumber}`],
      );
      db.run(
        `INSERT INTO effect VALUES ('work',?,?,1,?,'forge.write',?,'digest',1,
          'confirmed-applied',?,1)`,
        [
          `publication-${prNumber}`,
          issue,
          String(prNumber).padStart(32, "0"),
          JSON.stringify({
            action: "pr-open",
            repo: "sample/widgets",
            headBranch: `work/${prNumber}`,
            baseBranch: "main",
          }),
          JSON.stringify({ appliedProof: { forgeRecordId: String(prNumber) } }),
        ],
      );
    }
  });
  for (const one of table) await keepReviewed(hub, at, one.prNumber, one);
  const [asked] = reviewTable.filter(
    ({ review, conflict, draft, answered }) =>
      review === "name" && conflict && !draft && !answered,
  );
  if (!asked) throw new Error("The table has no review in a conflict");
  await keepReviewed(hub, at, 100, asked, SECRETS);
  const now = await counted(hub);
  const expected = table
    .filter(
      ({ review, conflict, draft, answered }) =>
        !draft && (answered ? !conflict : review === "name"),
    )
    .map(({ prNumber }) => pullId(prNumber));
  expect(now.waiting).toEqual(expected.toSorted());
  expect(now.waiting).toHaveLength(10);
  // A conflict that nobody asked this person about stays out of the feed,
  // unless Jig opened the pull request. No other repository is named.
  for (const { prNumber, review, conflict, draft, byJig, answered } of table)
    expect([prNumber, now.rows.includes(pullId(prNumber))]).toEqual([
      prNumber,
      !conflict || byJig || (review === "name" && !draft && !answered),
    ]);
  expect(JSON.stringify(now.rows)).not.toContain(":1002:");
  // The Hub makes no card of its own for them.
  const inConflict = table.filter(({ conflict }) => conflict);
  for (const { prNumber } of inConflict)
    expect(now.cards).not.toContain(pullId(prNumber));

  // The review comes, is answered, and the feed follows each time.
  const [other] = table.filter(
    ({ review, conflict, draft, byJig }) =>
      review === "none" && conflict && !draft && !byJig,
  );
  if (!other) throw new Error("The table has no conflict without a review");
  let { cursor } = now;
  for (const [change, key] of [
    [{ review: "name", answered: false }, "updates"],
    [{ review: "name", answered: true }, "removals"],
    [{ review: "name", answered: false }, "updates"],
    [{ review: "name", answered: false, draft: true }, "removals"],
  ] as const) {
    scratch.advance(1000);
    await keepReviewed(hub, scratch.clock.now(), other.prNumber, {
      ...other,
      ...change,
    });
    const answer = await askChanges(hub, { cursor }, now.headers);
    expect(answer.status).toBe(200);
    const batch = answer.payload as unknown as Batch;
    const named = { updates: ids(batch.updates), removals: batch.removals };
    expect(named[key]).toContain(pullId(other.prNumber));
    if (!batch.cursor) throw new Error("The batch has no cursor");
    cursor = batch.cursor;
  }
}, 30_000);
