// Scope: a repository with more open work than the Hub reads at once. Its
// snapshot comes in parts that a reader follows as pages of one list, running
// work comes first however quiet it is, and no page tells of hidden work.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { SnapshotAssembly } from "../../packages/app/src/viewer-state.ts";
import { runWatch } from "../../packages/harness/src/hub/watch.ts";
import { createRecoveredFeed } from "../../packages/hub/src/adapters/viewer/recovered-feed.ts";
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
function partedFeed(hub: TestHub, scratch: Scratch, partRows: number) {
  const feed = createRecoveredFeed({
    storage: hub.hub,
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
        views?: ("work" | "merge")[];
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
  const { pages, view } = await whole(partedFeed(hub, scratch, 1), {
    views: ["merge"],
  });
  expect([...view.rows.keys()]).toEqual([PULL]);
  expect(pages).toHaveLength(1);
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

  // An issue of a page already read moves to a repository out of the grant.
  const target = JSON.stringify(["1001", "12"]);
  const moved = await hub.hub.recordTrustedRead({
    captured: hub.hub.captureSourceTarget({
      partition: `tracker:${FORGE}`,
      target,
    }),
    sourceUpdatedAtMs: now + 1,
    coverage: "complete",
    reads: [
      {
        kind: "tracker",
        verifiedRepositoryId: SECRETS.repositoryId,
        observation: {
          sourceInstanceId: FORGE,
          namespace: "1001",
          itemId: "12",
          observedAtMs: now + 1,
          state: "open",
          title: "Now a secret",
        },
      },
    ],
  });
  expect(moved.ok).toBe(true);
  expect(await parted.ask(nextCursor)).toMatchObject(invalid);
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
