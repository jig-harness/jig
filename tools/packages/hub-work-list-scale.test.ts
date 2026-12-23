import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createRecoveredWorkList } from "../../packages/hub/src/adapters/viewer/recovered-work-list.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import type { LinkedItems } from "../../packages/hub/src/storage/index.ts";
import { workItemOperations } from "../../packages/hub/src/storage/work-items.ts";
import type { WorkListRequest } from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  keepIssue,
  openWork,
  PULL,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";
import { seedWorkList } from "./hub-work-list-scale-fixture.ts";

const sort: NonNullable<WorkListRequest["payload"]["sort"]> = [
  { field: "priority", direction: "asc" },
];
const MAX_PAGE = 10_000;
const wallTime = process.env.JIG_HUB_SCALE_WALL_TIME === "1";

/** CI measures work on the Hub thread. The isolated listener probe and the
 * wall-clock mode also measure time spent descheduled or waiting on disk. */
function elapsedMs() {
  if (wallTime) return performance.now();
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1_000;
}

const access: ViewerAccess = {
  instanceId: "hub",
  principalId: "viewer",
  principalKind: "human",
  audience: "browser",
  scopeDigest: "fixture",
  grantRevision: 1,
  grantExpiresAtMs: Number.MAX_SAFE_INTEGER,
  repositories: [WIDGETS.repoId, SECRETS.repoId],
  capabilities: ["work.read"],
  fleetScope: "none",
  visibleHostIds: [],
  teamIds: [],
};

test("Work list relationship reads are bounded independently of list length", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  seedWorkList(hub);
  using db = new Database(hub.config.databasePath, {
    safeIntegers: true,
    readonly: true,
  });
  let linkQueries = 0;
  const queries = drizzle(db, {
    logger: {
      logQuery(query) {
        if (/\b(?:FROM|JOIN) item_edge\b|\bAS branch_target\b/i.test(query))
          linkQueries++;
      },
    },
  });
  const list = createRecoveredWorkList({
    storage: workItemOperations(queries, scratch.clock.now),
    repositories: [WIDGETS, SECRETS],
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 0,
    now: scratch.clock.now,
  });
  const counts = [1, 50, 200].map((limit) => {
    linkQueries = 0;
    expect(list({ limit, sort }, access)).toMatchObject({
      ok: true,
      value: { page: { totalEstimate: 5_000 } },
    });
    return linkQueries;
  });
  expect(counts).toEqual([2, 2, 2]);
});

for (const [kind, path, payload] of [
  ["work.list", "/feed/work/list", { sort, limit: 50 }],
  [
    "viewer.snapshot",
    "/feed/snapshot",
    { views: ["work", "merge", "inbox"], limit: 50 },
  ],
] as const) {
  test(`${kind} serves its first page within 100 ms of ${wallTime ? "wall time" : "thread CPU time"} at 5,000 open items`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    seedWorkList(hub);
    await hub.admin.allowViewer({
      ...terms,
      repositories: access.repositories,
    });
    let longest = 0;
    let last = elapsedMs();
    const sample = () => {
      const current = elapsedMs();
      longest = Math.max(longest, current - last);
      last = current;
    };
    const timer = setInterval(sample, 1);
    const answer = await ask(
      hub,
      "feed",
      path,
      asAlice,
      frame(kind, payload),
    ).finally(() => {
      sample();
      clearInterval(timer);
    });
    expect(answer.status).toBe(200);
    expect(longest).toBeLessThanOrEqual(100);
  }, 30_000);
}

test("the batched list keeps a hold inherited from a pull's opening issue", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  seedWorkList(hub);
  storeWork(hub, (db) => {
    db.run(`INSERT INTO control_request VALUES
      ('work','issue-hold','issue:github.com:1001:100','hold','operator',1,'{}',NULL)`);
  });
  const found = await ask(
    hub,
    "feed",
    "/feed/work/list",
    asAlice,
    frame("work.list", {
      filter: { query: "#7" },
    }),
  );
  expect(found).toMatchObject({
    status: 200,
    payload: {
      items: [{ workId: PULL, blockerKinds: expect.arrayContaining(["hold"]) }],
    },
  });
});

const viewers: readonly ViewerAccess[] = [
  {
    ...access,
    principalId: "owner",
    fleetScope: "all",
    visibleHostIds: ["d".repeat(32)],
  },
  { ...access, principalId: "contributor", repositories: [WIDGETS.repoId] },
  { ...access, principalId: "other", repositories: [SECRETS.repoId] },
];

for (const viewer of viewers) {
  test(`the 5,000-item list matches single-row reads for ${viewer.principalId} across page boundaries`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    seedWorkList(hub);
    const now = scratch.clock.now();
    const done = `issue:${FORGE}:1001:91`;
    const withdrawn = `issue:${FORGE}:1001:92`;
    await keepIssue(hub, done, now - 60_000, {
      state: "closed",
      closedAtMs: now - 60_000,
      workflowState: "done",
    });
    await keepIssue(hub, withdrawn, now - 60_000);
    storeWork(hub, (db) => {
      db.run(
        `UPDATE source_item SET repo=NULL WHERE p='tracker:github.com' AND item='["1001","92"]'`,
      );
      db.run(`INSERT INTO effect
      SELECT p,'launch-'||reservation,work_id,attempt_no,substr(invocation,1,31)||'a',
        'launch','{"model":"test-model"}',digest,expires_ms,'settled',
        '{"startedAtMs":1,"appliedProof":{"exitedAtMs":2}}',consumed_ms
      FROM effect WHERE reservation='publication-100'`);
    });
    const settings = {
      repositories: [WIDGETS, SECRETS],
      cursorKey: new Uint8Array(32),
      recoveryEpoch: 0,
      now: scratch.clock.now,
    };
    const publicList = createRecoveredWorkList({
      ...settings,
      storage: hub.hub,
    });
    type PagedQuery = WorkListRequest["payload"] & { limit: number };
    const broadQueries: readonly PagedQuery[] = [
      { sort, limit: 200 },
      { sort: [{ field: "updatedAtMs", direction: "desc" }], limit: 200 },
      {
        filter: { includeRecentlyDone: true },
        sort: [{ field: "closedAtMs", direction: "desc" }],
        limit: 200,
      },
    ];
    const filteredQueries: readonly PagedQuery[] = [
      {
        filter: { hostIds: ["d".repeat(32)] },
        sort: [{ field: "driveState", direction: "asc" }],
        limit: 200,
      },
      { filter: { pullRefs: [{ prNumber: 7 }] }, limit: 200 },
      {
        filter: { issueKeys: ["100", "3"], repoIds: [WIDGETS.repoId] },
        limit: 1,
      },
      {
        filter: { issueKeys: ["91", "92"], includeRecentlyDone: true },
        limit: 1,
      },
    ];
    // Broad sorts check the first page and its continuation against the whole
    // reference. The filtered cases walk to the end and cover attempts, linked
    // pulls and issues, and recently ended or withdrawn items.
    const cases = [
      ...broadQueries.map((query) => ({ query, maxPages: 2 })),
      ...filteredQueries.map((query) => ({ query, maxPages: Infinity })),
    ];
    using fixtureDb = new Database(hub.config.databasePath, { readonly: true });
    const dataVersion = fixtureDb.query("PRAGMA data_version");
    const beforeReads = dataVersion.get();
    const links = new Map<string, LinkedItems>();
    const unfiltered = new Map<
      string,
      ReturnType<typeof hub.hub.openWorkItems>
    >();
    for (const { query, maxPages } of cases) {
      const singleRowList = createRecoveredWorkList({
        ...settings,
        storage: {
          linkedItems: (ref, ids) => {
            const key = JSON.stringify([ref.partition, ref.item, ids]);
            const found = links.get(key) ?? hub.hub.linkedItems(ref, ids);
            links.set(key, found);
            return found;
          },
          // Omitting the batch options selects candidates and resolves links
          // via the single-row path above.
          openWorkItems: (ids, limit, since, search) => {
            if (search) return hub.hub.openWorkItems(ids, limit, since, search);
            // Sorting the same candidates does not change the reference read.
            const key = JSON.stringify([ids, limit, since]);
            const found =
              unfiltered.get(key) ?? hub.hub.openWorkItems(ids, limit, since);
            unfiltered.set(key, found);
            return found;
          },
        },
      });
      // Keep the full reference for ordering, counts and visibility checks.
      const whole = singleRowList({ ...query, limit: MAX_PAGE }, viewer);
      if (!whole.ok) throw new Error(whole.code);
      expect(whole.value.page.hasMore).toBe(false);
      const size = query.limit;
      let payload = query;
      let offset = 0;
      const seen = new Set<string>();
      for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
        const after = publicList(payload, viewer);
        if (!after.ok) throw new Error(after.code);
        const { items, page } = after.value;
        expect(items).toEqual(whole.value.items.slice(offset, offset + size));
        offset += items.length;
        expect(page).toMatchObject({
          limit: size,
          hasMore: offset < whole.value.items.length,
          totalEstimate: whole.value.page.totalEstimate,
          watermarkRevision: whole.value.page.watermarkRevision,
        });
        const { nextCursor } = page;
        expect(nextCursor).toEqual(page.hasMore ? expect.any(String) : null);
        if (nextCursor === null) break;
        expect(seen.has(nextCursor)).toBe(false);
        seen.add(nextCursor);
        payload = { ...query, pageCursor: nextCursor };
      }
      expect(offset).toBe(Math.min(whole.value.items.length, size * maxPages));
    }
    const first = publicList({ sort, limit: 1 }, viewer);
    if (!first.ok) throw new Error(first.code);
    const { nextCursor: pageCursor } = first.value.page;
    if (!pageCursor) throw new Error("Expected a second page");
    expect(
      publicList(
        { sort, limit: 1, pageCursor },
        { ...viewer, principalId: "another-viewer" },
      ),
    ).toMatchObject({ ok: false, code: "cursor-invalid" });
    // Both readers run synchronously after seeding. The separate read-only
    // connection detects any committed write during these comparisons.
    expect(dataVersion.get()).toEqual(beforeReads);
  }, 60_000);
}
