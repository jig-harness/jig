import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createRecoveredWorkList } from "../../packages/hub/src/adapters/viewer/recovered-work-list.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { workItemOperations } from "../../packages/hub/src/storage/work-items.ts";
import type { WorkListRequest } from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  keepIssue,
  openWork,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";
import { seedWorkList } from "./hub-work-list-scale-fixture.ts";

const sort: NonNullable<WorkListRequest["payload"]["sort"]> = [
  { field: "priority", direction: "asc" },
];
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
  test(`${kind} serves its first page within 100 ms at 5,000 open items`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    seedWorkList(hub);
    await hub.admin.allowViewer({
      ...terms,
      repositories: access.repositories,
    });
    let longest = 0;
    let last = performance.now();
    const sample = () => {
      const current = performance.now();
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

test("the 5,000-item list matches single-row reads for each viewer and page", async () => {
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
  const publicList = createRecoveredWorkList({ ...settings, storage: hub.hub });
  const singleRowList = createRecoveredWorkList({
    ...settings,
    storage: {
      linkedItems: hub.hub.linkedItems,
      openWorkItems: (ids, limit, since, search) =>
        hub.hub.openWorkItems(ids, limit, since, search),
    },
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
  const queries: readonly WorkListRequest["payload"][] = [
    { sort, limit: 50 },
    { sort: [{ field: "updatedAtMs", direction: "desc" }], limit: 50 },
    {
      filter: { includeRecentlyDone: true },
      sort: [{ field: "closedAtMs", direction: "desc" }],
    },
    {
      filter: { hostIds: ["d".repeat(32)] },
      sort: [{ field: "driveState", direction: "asc" }],
    },
    { filter: { pullRefs: [{ prNumber: 7 }] } },
    {
      filter: { issueKeys: ["100", "3"], repoIds: [WIDGETS.repoId] },
      limit: 1,
    },
    {
      filter: { issueKeys: ["91", "92"], includeRecentlyDone: true },
      limit: 1,
    },
  ];
  for (const viewer of viewers) {
    for (const query of queries) {
      let payload = query;
      for (let page = 0; page < 2; page++) {
        const before = singleRowList(payload, viewer);
        const after = publicList(payload, viewer);
        expect(after).toEqual(before);
        if (!after.ok || !after.value.page.nextCursor) break;
        payload = { ...query, pageCursor: after.value.page.nextCursor };
      }
    }
  }
}, 60_000);
