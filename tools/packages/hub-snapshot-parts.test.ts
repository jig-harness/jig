// Scope: a repository with more open work than the Hub reads at once. Its
// snapshot comes in parts that a reader follows as pages of one list, running
// work comes first however quiet it is, and no page tells of hidden work.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { SnapshotAssembly } from "../../packages/app/src/viewer-state.ts";
import { runWatch } from "../../packages/harness/src/hub/watch.ts";
import { createRecoveredFeed } from "../../packages/hub/src/adapters/viewer/recovered-feed.ts";
import { viewerCursors } from "../../packages/hub/src/adapters/viewer/cursor.ts";
import type { PageCursor } from "../../packages/hub/src/adapters/viewer/feed-cursors.ts";
import { dashboardRosters } from "../../packages/hub/src/adapters/viewer/dashboard-roster.ts";
import { createRecoveredWorkList } from "../../packages/hub/src/adapters/viewer/recovered-work-list.ts";
import { snapshotPart } from "../../packages/hub/src/adapters/viewer/snapshot-parts.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import type {
  ViewerRowUpdate,
  ViewerSnapshotReply,
  WorkListReply,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  enrollmentScratch,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, refused, terms } from "./hub-viewer-requests.ts";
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
import {
  manageListedPulls,
  seedWorkList,
} from "./hub-work-list-scale-fixture.ts";

type Snapshot = ViewerSnapshotReply["payload"];
type Page = Pick<Snapshot, "cursor" | "page" | "rows" | "streamSeq">;
const ACTIVE = { ...asAlice, "x-jig-active-work": "1" };
const issueId = (n: number | string) => `issue:${FORGE}:1001:${n}`;
const ids = (rows: readonly ViewerRowUpdate[]) =>
  rows.map(({ workId }) => workId);
const sorted = (workIds: Iterable<string>) => [...workIds].sort();

/** Open issues `from..to`, each changed later than all of the fixture's work. */
const seed = (
  hub: TestHub,
  atMs: number,
  from: number,
  to: number,
  { repositoryId } = WIDGETS,
) =>
  storeWork(hub, (db) => {
    // This connection must leave the checkpoint to the Hub.
    db.exec("PRAGMA wal_autocheckpoint=0");
    db.run(
      `WITH RECURSIVE issues(n) AS (
        VALUES(CAST(?1 AS INTEGER)) UNION ALL SELECT n+1 FROM issues WHERE n<?2
      )
      INSERT INTO source_item (p,item,source_kind,source_state,repo,issue_key,
        family_revision,evidence_rev,title,workflow,assignee,presence)
      SELECT 'tracker:github.com',json_array(?3,CAST(n AS TEXT)),'issue','open',
        ?3,CAST(n AS TEXT),'{}',n,'Issue '||n,'queued','alice','{}'
      FROM issues`,
      [from, to, repositoryId],
    );
    db.run(
      `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
        SELECT p,'connector-hint',item,1,item,?,'{}' FROM source_item
        WHERE repo=? AND CAST(issue_key AS INTEGER) BETWEEN ? AND ?`,
      [atMs, repositoryId, from, to],
    );
  });

/** An attempt that has been at work since long before anything else changed. */
const run = (hub: TestHub, workId: string, nowMs: number) =>
  storeWork(hub, (db) => {
    db.exec("PRAGMA wal_autocheckpoint=0");
    db.run(
      "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,?,?,NULL,NULL,NULL,1)",
      [workId, "d".repeat(32), `lease-${workId}`, nowMs + 60 * MINUTE],
    );
  });

/** The tracker moves the fixture's issue to a repository out of the grant. */
async function moveAway(hub: TestHub, atMs: number) {
  const target = JSON.stringify(["1001", "12"]);
  const moved = await hub.hub.recordTrustedRead({
    captured: hub.hub.captureSourceTarget({
      partition: `tracker:${FORGE}`,
      target,
    }),
    sourceUpdatedAtMs: atMs,
    coverage: "complete",
    reads: [
      {
        kind: "tracker",
        verifiedRepositoryId: SECRETS.repositoryId,
        observation: {
          sourceInstanceId: FORGE,
          namespace: "1001",
          itemId: "12",
          observedAtMs: atMs,
          state: "open",
          title: "Now a secret",
        },
      },
    ],
  });
  expect(moved.ok).toBe(true);
}

const reader = {
  repositories: [WIDGETS.repoId],
  capabilities: ["work.read"],
  visibleHostIds: [],
  teamIds: [],
  principalId: "person",
  workIdentities: [{ source: FORGE, id: "alice" }],
  grantRevision: 1,
  scopeDigest: "scope",
  audience: "app",
} as unknown as ViewerAccess;

/** A feed that reads this many rows at once. */
function partedFeed(
  hub: TestHub,
  scratch: Scratch,
  partRows: number,
  storage: Partial<TestHub["hub"]> = {},
  options: Partial<Parameters<typeof createRecoveredFeed>[0]> = {},
) {
  const feed = createRecoveredFeed({
    ...options,
    storage: { ...hub.hub, ...storage },
    repositories: [WIDGETS, SECRETS],
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 0,
    now: scratch.clock.now,
    partRows,
  });
  const views = ["work" as const, "merge" as const];
  return {
    feed,
    ask: async (
      pageCursor?: string | null,
      {
        access = reader,
        activeWork = false,
        ...payload
      }: {
        access?: ViewerAccess;
        activeWork?: boolean;
        limit?: number;
        views?: ("work" | "merge" | "inbox" | "health")[];
      } = {},
    ) => {
      const query = {
        views,
        limit: 2,
        ...payload,
        ...(pageCursor ? { pageCursor } : {}),
      };
      return !pageCursor || feed.startsPart(pageCursor)
        ? await feed.snapshotInSlices(
            query,
            access,
            false,
            new AbortController().signal,
            async () => access,
            activeWork,
          )
        : feed.snapshot(query, access, undefined, false, activeWork);
    },
  };
}
type Parted = ReturnType<typeof partedFeed>;

async function pageOf(
  parted: Parted,
  pageCursor?: string | null,
  options?: Parameters<Parted["ask"]>[1],
): Promise<Page> {
  const answer = await parted.ask(pageCursor, options);
  assert(answer?.ok, JSON.stringify(answer));
  return answer.value;
}

/** Every page as the dashboard puts them together, which refuses a list of
 * two moments and a row that comes twice. */
async function whole(
  parted: Parted,
  options?: Parameters<Parted["ask"]>[1],
  between?: (page: number) => Promise<void>,
) {
  const pages: Page[] = [];
  const assembly = new SnapshotAssembly();
  for (let cursor: string | undefined; ; ) {
    const page = await pageOf(parted, cursor, options);
    pages.push(page);
    const next = assembly.add(page as Snapshot);
    if (typeof next !== "string") return { pages, view: next };
    cursor = next;
    await between?.(pages.length);
  }
}

test("a snapshot in parts has the rows of one that fits, at every size", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  seed(hub, now, 100, 110);
  seed(hub, now, 200, 205, SECRETS);
  for (const workId of [issueId(110), issueId(103), HIDDEN])
    run(hub, workId, now);
  for (const activeWork of [false, true]) {
    const { pages, view } = await whole(partedFeed(hub, scratch, 10_000), {
      activeWork,
    });
    expect(view.rows.size).toBe(activeWork ? 12 : 13);
    for (const partRows of [1, 2, 3, 5, 12, 13])
      for (const limit of [1, 2, 200]) {
        const parted = await whole(partedFeed(hub, scratch, partRows), {
          activeWork,
          limit,
        });
        expect(sorted(parted.view.rows.keys())).toEqual(
          sorted(view.rows.keys()),
        );
        expect(parted.pages.map(({ page }) => page.totalEstimate)).toEqual(
          parted.pages.map(() => view.rows.size),
        );
        expect(new Set(parted.pages.map(({ cursor }) => cursor)).size).toBe(1);
        expect(
          ids(parted.pages.flatMap(({ rows }) => rows)).slice(0, 2),
        ).toEqual(
          partRows === 1
            ? [issueId(103), expect.any(String)]
            : [issueId(103), issueId(110)],
        );
      }
    expect(pages.length).toBeGreaterThan(1);
  }
});

test("a part without rows of its own is passed over", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  for (const prNumber of [1, 2, 3, 4])
    await keepPull(hub, now, undefined, {
      facts: { prNumber, mergeableState: "dirty" },
    });
  const parted = partedFeed(hub, scratch, 1);
  const { pages, view } = await whole(parted, { views: ["merge", "inbox"] });
  expect([...view.rows.keys()]).toEqual([PULL]);
  expect(pages).toHaveLength(1);

  // One of those passed over loses its conflict before the next part is read.
  const reads = hub.hub.readViewer;
  let read = 0;
  const changing = partedFeed(hub, scratch, 1, {
    readViewer: async (...args) => {
      if (++read === 2)
        await keepPull(hub, now + 1, undefined, {
          facts: { prNumber: 1, mergeableState: "clean" },
        });
      return await reads(...args);
    },
  });
  const later = await whole(changing, { views: ["merge", "inbox"] });
  expect(read).toBeGreaterThan(2);
  const batch = changing.feed.changes(
    { cursor: later.view.cursor },
    reader,
    false,
  );
  assert(batch.ok);
  expect(ids(batch.value.updates)).toEqual([`pull:${FORGE}:1001:1`]);
});

test("the feed tells what changed while the parts were read", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  seed(hub, now, 100, 105);
  run(hub, issueId(105), now);
  const parted = partedFeed(hub, scratch, 2);
  const { pages, view } = await whole(parted, undefined, async (page) => {
    if (page !== 1) return;
    // The running one ends, one that was not read yet closes and another
    // changes, and a new one takes a place that the parts have passed.
    storeWork(hub, (db) => {
      db.run("UPDATE attempt SET terminal='failed'");
    });
    await keepIssue(hub, issueId(104), now + 1, {
      state: "closed",
      closedAtMs: now,
    });
    await keepIssue(hub, issueId(103), now + 1, { title: "Renamed" });
    await keepIssue(hub, issueId("1"), now + 1);
  });
  expect(ids(pages[0]?.rows ?? [])).toEqual([issueId(105), issueId(100)]);
  expect(view.rows.has(issueId(104))).toBe(false);
  const batch = parted.feed.changes({ cursor: view.cursor }, reader, false);
  assert(batch.ok);
  const { updates, removals } = batch.value;
  expect(removals).toEqual([issueId(104)]);
  expect(sorted(ids(updates))).toEqual(sorted([issueId(1), issueId(103)]));
});

test("a dashboard in parts leaves who joins it meanwhile to the feed", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  seed(hub, now, 100, 105);
  const parted = partedFeed(hub, scratch, 2);
  const options = { activeWork: true };
  const joined = issueId(999);
  const { view } = await whole(parted, options, async (page) => {
    if (page === 1)
      await keepIssue(hub, joined, now + 1, {
        assignee: "alice",
        assignees: ["alice"],
        workflowState: "queued",
      });
  });
  expect(view.rows.has(joined)).toBe(false);
  const access = { ...reader, activeWork: true };
  const prepared = await parted.feed.prepareChanges(
    { cursor: view.cursor },
    access,
    new AbortController().signal,
  );
  const batch = parted.feed.changes(
    { cursor: view.cursor },
    access,
    false,
    undefined,
    prepared,
  );
  assert(batch.ok);
  expect(ids(batch.value.updates)).toEqual([joined]);
});

test("the next part is read only for the same viewer, grant and query", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  seed(hub, now, 100, 105);
  run(hub, issueId(105), now);
  const parted = partedFeed(hub, scratch, 2);
  const {
    page: { nextCursor },
  } = await pageOf(parted);
  assert(nextCursor && parted.feed.startsPart(nextCursor));
  const invalid = { ok: false, code: "cursor-invalid" };
  for (const access of [
    { ...reader, principalId: "other" },
    { ...reader, audience: "cli" },
  ] as ViewerAccess[])
    expect(await parted.ask(nextCursor, { access })).toMatchObject(invalid);
  for (const other of [{ activeWork: true }, { views: ["merge" as const] }])
    expect(await parted.ask(nextCursor, other)).toMatchObject(invalid);
  expect(
    await parted.ask(nextCursor, { access: { ...reader, grantRevision: 2 } }),
  ).toMatchObject({ ok: false, code: "grant-changed" });
  // A Hub that started again no longer knows which running work came first.
  expect(await partedFeed(hub, scratch, 2).ask(nextCursor)).toMatchObject(
    invalid,
  );
  expect((await pageOf(parted, nextCursor)).rows).toHaveLength(2);

  // The next part can be asked for as long as the pages of this one.
  scratch.advance(5 * MINUTE);
  expect(await parted.ask(nextCursor)).toMatchObject(invalid);
  const fresh = (await pageOf(parted)).page.nextCursor;
  // An issue of a page already read moves to a repository out of the grant.
  await moveAway(hub, now + 1);
  expect(await parted.ask(fresh)).toMatchObject(invalid);
});

test("an item that leaves while the next part is read ends the snapshot", async () => {
  for (const [partRows, limit] of [
    [2, 2],
    [3, 1],
  ] as const) {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const now = scratch.clock.now();
    seed(hub, now, 100, 109);
    const reads = hub.hub.readViewer;
    let leaves = false;
    const parted = partedFeed(hub, scratch, partRows, {
      readViewer: async (...args) => {
        if (leaves) await moveAway(hub, now + 1);
        leaves = false;
        return await reads(...args);
      },
    });
    let { nextCursor } = (await pageOf(parted, null, { limit })).page;
    while (nextCursor && !parted.feed.startsPart(nextCursor))
      ({ nextCursor } = (await pageOf(parted, nextCursor, { limit })).page);
    leaves = true;
    expect(await parted.ask(nextCursor, { limit })).toMatchObject({
      ok: false,
      code: "cursor-invalid",
    });
    expect(leaves).toBe(false);
  }
});

test("Health that changes between the parts is told by the feed", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  seed(hub, scratch.clock.now(), 100, 102);
  let degradedSources: string[] = [];
  const parted = partedFeed(
    hub,
    scratch,
    2,
    {},
    {
      sourceHealth: () => ({ degradedSources }),
    },
  );
  const options = {
    access: {
      ...reader,
      capabilities: ["work.read", "health.read"],
    } as ViewerAccess,
    views: ["work", "health"] as ("work" | "health")[],
  };
  const { pages } = await whole(parted, options, async () => {
    degradedSources = ["github.com"];
  });
  expect(pages.length).toBeGreaterThan(1);
  for (const { cursor } of pages) {
    const batch = parted.feed.changes({ cursor }, options.access, false);
    assert(batch.ok);
    expect(batch.value.healthDelta?.degradedSources).toEqual(["github.com"]);
  }
});

test("a dashboard of any size keeps the members its next part needs", () => {
  const rosters = dashboardRosters();
  const members = Array.from({ length: 64_001 }, (_, n) => issueId(n));
  rosters.remember(["other"]);
  expect(rosters.get(rosters.remember(members))?.size).toBe(64_001);
  const next = rosters.remember(["next"]);
  expect(rosters.get(next)?.size).toBe(1);
});

test("a dashboard loads to its end while the members of other readers change", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  seed(hub, now, 10_000, 22_000);
  const parted = partedFeed(hub, scratch, 10_000);
  const options = { activeWork: true, limit: 200 };
  const access = { ...reader, activeWork: true };
  let { cursor } = await pageOf(parted, null, options);
  let joined = 0;
  const { view } = await whole(parted, options, async (page) => {
    // Each change gives the other reader another set of 12,000 members.
    if (page % 7) return;
    joined++;
    await keepIssue(hub, issueId(90_000 + joined), now + joined, {
      assignee: "alice",
      assignees: ["alice"],
      workflowState: "queued",
    });
    const prepared = await parted.feed.prepareChanges(
      { cursor },
      access,
      new AbortController().signal,
    );
    const batch = parted.feed.changes(
      { cursor },
      access,
      false,
      undefined,
      prepared,
    );
    assert(batch.ok && batch.value.cursor);
    expect(ids(batch.value.updates)).toEqual([issueId(90_000 + joined)]);
    cursor = batch.value.cursor;
  });
  expect(joined).toBeGreaterThan(6);
  expect(view.rows.size).toBeGreaterThan(12_000);
}, 60_000);

test("a Hub that knows no parts refuses the cursor between two of them", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  seed(hub, scratch.clock.now(), 100, 105);
  const parted = partedFeed(hub, scratch, 3);
  let { nextCursor } = (await pageOf(parted, null, { limit: 1 })).page;
  while (nextCursor && !parted.feed.startsPart(nextCursor))
    ({ nextCursor } = (await pageOf(parted, nextCursor, { limit: 1 })).page);
  assert(nextCursor);
  // An older Hub reads neither field, and would find the list at its end.
  const cursors = viewerCursors(new Uint8Array(32));
  const opened = cursors.open("viewer.snapshot", nextCursor);
  assert(opened.ok);
  const older = { ...(opened.value as PageCursor) };
  Reflect.deleteProperty(older, "part");
  Reflect.deleteProperty(older, "ended");
  expect(
    await parted.ask(cursors.seal("viewer.snapshot", older), { limit: 1 }),
  ).toMatchObject({ ok: false, code: "cursor-invalid" });
});

test("the list goes on in the order of its first page", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  seedWorkList(hub, true);
  manageListedPulls(hub, now);
  const list = createRecoveredWorkList({
    storage: hub.hub,
    repositories: [WIDGETS],
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 0,
    now: scratch.clock.now,
  });
  const rows: ViewerRowUpdate[] = [];
  for (let pageCursor: string | undefined, page = 0; page < 8; page++) {
    const answer = list(
      { limit: 200, ...(pageCursor ? { pageCursor } : {}) },
      reader,
    );
    assert(answer.ok);
    rows.push(...answer.value.items);
    pageCursor = answer.value.page.nextCursor ?? undefined;
  }
  const times = rows.map(({ updatedAtMs }) => updatedAtMs);
  expect(times).toEqual([...times].sort((a, b) => b - a));
  expect(new Set(ids(rows)).size).toBe(rows.length);
  // A pull request just read again is new although nothing about it changed.
  const pulls = ids(rows).filter((workId) => workId.startsWith("pull:"));
  expect(pulls.length).toBeGreaterThanOrEqual(999);
});

test("an attempt whose lease has ended does not come before running work", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  seed(hub, now, 100, 105);
  run(hub, issueId(104), now - 61 * MINUTE);
  run(hub, issueId(105), now);
  const { rows } = await pageOf(partedFeed(hub, scratch, 1));
  expect(rows).toMatchObject([{ workId: issueId(105), state: "running" }]);
});

test("a part takes each item once whatever starts or ends to run", () => {
  const work = ["a", "b", "c", "d", "e"];
  const first = snapshotPart(work, 2, () => ["d", "hidden"]);
  expect(first).toEqual({
    page: ["d", "a"],
    rest: { after: "a", remaining: 3, ahead: ["d"] },
  });
  const next = snapshotPart(work, 2, () => ["a", "e"], {
    after: "a",
    shown: new Set(["d"]),
  });
  expect(next).toEqual({
    page: ["b", "c"],
    rest: { after: "c", remaining: 1, ahead: [] },
  });
  expect(snapshotPart(work, 5, () => [])).toEqual({ page: work });
});

const MANY = 10_020;

test("a repository with more than 10,000 open items is shown in pages, with quiet running work", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  seed(hub, now, 10_000, 9_999 + MANY);
  seed(hub, now, 50_000, 50_099, SECRETS);
  run(hub, ISSUE, now);
  run(hub, HIDDEN, now);
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: FORGE, id: "alice" }],
  });
  const read = async (headers: Record<string, string>) => {
    const assembly = new SnapshotAssembly();
    let first: Snapshot | undefined;
    for (let cursor: string | undefined; ; ) {
      const answer = await ask(
        hub,
        "feed",
        "/feed/snapshot",
        headers,
        frame("viewer.snapshot", {
          views: ["work", "merge", "inbox", "health"],
          limit: 200,
          ...(cursor ? { pageCursor: cursor } : {}),
        }),
      );
      expect(answer.status).toBe(200);
      expect(JSON.stringify(answer.payload)).not.toMatch(/:1002:|secret/i);
      const page = answer.payload as unknown as Snapshot;
      first ??= page;
      expect(page.page.totalEstimate).toBe(MANY + 2);
      // Within the viewer's 240 requests a minute.
      scratch.advance(300);
      const next = assembly.add(page);
      if (typeof next !== "string") return { first, view: next };
      cursor = next;
    }
  };
  for (const headers of [asAlice, ACTIVE]) {
    const { first, view } = await read(headers);
    expect(first.rows[0]).toMatchObject({ workId: ISSUE, state: "running" });
    expect(view.rows.size).toBe(MANY + 2);
    const quiet = await ask(
      hub,
      "feed",
      "/feed/changes",
      headers,
      frame("viewer.changes", { cursor: view.cursor }),
    );
    expect(quiet.payload).toMatchObject({ updates: [], removals: [] });

    // A reader away for longer than the feed reaches back starts again.
    storeWork(hub, (db) => {
      db.run("UPDATE recovery_position SET serial=serial+20001");
    });
    const again = await read(headers);
    expect(again.view.rows.get(ISSUE)).toMatchObject({ state: "running" });
  }
}, 120_000);

test("the work list goes on past 10,000 open items", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  seed(hub, now, 10_000, 9_999 + MANY);
  seed(hub, now, 50_000, 50_099, SECRETS);
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: FORGE, id: "alice" }],
  });
  const next = issueId(15_000);
  storeWork(hub, (db) => {
    db.exec("PRAGMA wal_autocheckpoint=0");
    db.run(
      `INSERT INTO work_order VALUES ('work',?,'refs/heads/main',1,1,NULL,1,
        '{"pickupPosition":0}')`,
      [next],
    );
  });
  const list = (payload: object) => {
    // The listener's lane fills again with time.
    scratch.advance(1_000);
    return ask(
      hub,
      "feed",
      "/feed/work/list",
      asAlice,
      frame("work.list", { limit: 200, ...payload }),
    );
  };
  for (const query of [
    {},
    { sort: [{ field: "priority", direction: "asc" }] },
    { filter: { group: "queue" } },
    {
      filter: { group: "queue" },
      sort: [{ field: "workId", direction: "desc" }],
    },
  ]) {
    const first = await list(query);
    expect(first.status).toBe(200);
    const { items, page } =
      first.payload as unknown as WorkListReply["payload"];
    expect(page.hasMore).toBe(true);
    const second = await list({ ...query, pageCursor: page.nextCursor });
    expect(second.status).toBe(200);
    const later = second.payload as unknown as WorkListReply["payload"];
    expect(new Set([...ids(items), ...ids(later.items)]).size).toBe(400);
    expect(later.page.totalEstimate).toBe(page.totalEstimate);
    expect(page.totalEstimate).toBeLessThanOrEqual(MANY + 2);
  }
  const queue = await list({ filter: { group: "queue" }, limit: 1 });
  expect(
    ids((queue.payload as unknown as WorkListReply["payload"]).items),
  ).toEqual([next]);
  // A filter that has to judge every row still refuses, and cuts nothing.
  expect(await list({ filter: { issueLabels: { any: ["bug"] } } })).toEqual(
    refused(503, "hub-busy"),
  );
}, 60_000);

test("the watch command keeps quiet running work in a snapshot it cuts", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  seed(hub, now, 1_000, 1_600);
  run(hub, ISSUE, now);
  const stop = new AbortController();
  const seen = Promise.withResolvers<{
    payload: { complete: boolean; rows: ViewerRowUpdate[] };
  }>();
  const watch = runWatch(
    client(hub, await cliToken(hub)),
    { repo: WIDGETS.repoId } as Parameters<typeof runWatch>[1],
    stop.signal,
    async (text) => seen.resolve(JSON.parse(text.trim().split("\n")[0] ?? "")),
  );
  const { payload } = await Promise.race([
    seen.promise,
    watch.then((ended) => Promise.reject(new Error(JSON.stringify(ended)))),
  ]);
  stop.abort();
  await watch;
  expect(payload.complete).toBe(false);
  expect(payload.rows).toHaveLength(500);
  expect(payload.rows[0]).toMatchObject({ workId: ISSUE, state: "running" });
});
