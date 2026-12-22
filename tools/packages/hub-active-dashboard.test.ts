import { expect, test } from "bun:test";
import type {
  ViewerBatchReply,
  ViewerRowUpdate,
  ViewerSnapshotReply,
} from "@jig/protocol/contract";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  ISSUE,
  keepIssue,
  openWork,
  PULL,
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
  const entered = await askChanges(hub, { cursor: compact.cursor }, active);
  expect(entered.status).toBe(200);
  const batch = entered.payload as unknown as Batch;
  expect(ids(batch.updates)).toContain(ISSUE);
  expect(batch.cursor).toBeString();

  scratch.advance(1);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    assignee: null,
    workflowState: "in-progress",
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
  storeWork(hub, (db) => {
    db.run(`WITH RECURSIVE issues(n) AS (
        VALUES(1) UNION ALL SELECT n+1 FROM issues WHERE n<4500
      )
      INSERT INTO source_item (p,item,source_kind,source_state,repo,issue_key,
        family_revision,evidence_rev,title,workflow,assignee,presence)
      SELECT 'tracker:linear', json_array('team', 'id-'||n), 'issue', 'open',
        '1001', 'TEST-'||n, '{}', n, 'Issue '||n,
        CASE WHEN n<=201 THEN 'in-progress' ELSE 'backlogged' END,
        CASE WHEN n<=201 THEN 'Reader' ELSE NULL END, '{}' FROM issues`);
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

test("the roster uses the viewer's configured forge login for its repository owner", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const own = "issue:github.com:1001:13";
  await hub.admin.allowViewer({ ...terms, forgeLogins: { sample: "alice" } });
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    assignee: "bob",
    workflowState: "in-progress",
  });
  await keepIssue(hub, own, scratch.clock.now(), {
    assignee: "Alice",
    workflowState: "in-progress",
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
