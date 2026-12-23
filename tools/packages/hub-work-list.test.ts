// Scope: what `work.list` answers to each filter, order and page cursor, over
// work that trusted reads brought into a whole test Hub.
import { expect, test } from "bun:test";
import { createRecoveredWorkList } from "../../packages/hub/src/adapters/viewer/recovered-work-list.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import {
  sourceItemOf,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import type { WorkListFilter } from "../../packages/protocol/src/contract/entry.ts";
import {
  enrollmentScratch,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  asAlice,
  ask,
  bearer,
  DAY,
  frame,
  refused,
  terms,
} from "./hub-viewer-requests.ts";
import {
  cliToken,
  FORGE,
  HIDDEN,
  ISSUE,
  keepIssue,
  keepPull,
  openWork,
  PULL,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const HOST = "d".repeat(32);
const at = (number: number) => `issue:${FORGE}:1001:${number}`;

const list = (
  hub: TestHub,
  payload: object = {},
  headers: Record<string, string> = asAlice,
) => ask(hub, "feed", "/feed/work/list", headers, frame("work.list", payload));

interface Listed {
  readonly items: readonly { readonly workId: string }[];
  readonly page: {
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly totalEstimate: number;
  };
}

async function listed(hub: TestHub, payload: object = {}) {
  const answer = await list(hub, payload);
  expect(answer).toMatchObject({ status: 200 });
  const { items, page } = answer.payload as unknown as Listed;
  return { ids: items.map(({ workId }) => workId), ...page };
}

const LINEAR = "linear";
const linearAt = (number: number) => `issue:${LINEAR}:team:${number}`;

async function keepTrackerIssue(
  hub: TestHub,
  workId: string,
  atMs: number,
  assignee: string | null,
  assigneeId: string | null,
) {
  const [, , namespace = "", itemId = ""] = workId.split(":");
  const ref = sourceItemOf(workId);
  if (!ref) throw new Error(`not a tracker item: ${workId}`);
  const captured = hub.hub.captureSourceTarget({
    partition: ref.partition,
    target: ref.item,
  });
  expect(
    await hub.hub.recordTrustedRead({
      captured,
      sourceUpdatedAtMs: atMs,
      coverage: "complete",
      reads: [
        {
          kind: "tracker",
          verifiedRepositoryId: WIDGETS.repositoryId,
          observation: {
            sourceInstanceId: LINEAR,
            namespace,
            itemId,
            observedAtMs: atMs + 1,
            state: "open",
            title: `Tracker ${itemId}`,
            workflowState: "in-progress",
            assignee,
            assigneeId,
          },
        },
      ],
      links: [],
    }),
  ).toEqual({ ok: true, changed: true });
}

/** Change a stored tracker issue's assignee as the schema-8 writeRow did: its
 * SQL lists only the columns it knows, so a non-NULL assignee_id keeps its id. */
function changeAssigneeThroughOlderRelease(
  hub: TestHub,
  workId: string,
  atMs: number,
  assignee: string | null,
  assigneeId: string | null,
) {
  const ref = sourceItemOf(workId);
  if (!ref) throw new Error(`not a tracker item: ${workId}`);
  storeWork(hub, (db) => {
    const row = db
      .query<
        { family_revision: string; evidence_rev: number; presence: string },
        [string, string]
      >(
        "SELECT family_revision,evidence_rev,presence FROM source_item WHERE p=? AND item=?",
      )
      .get(ref.partition, ref.item);
    if (!row) throw new Error(`no stored item: ${workId}`);
    const revision =
      Number(
        db
          .query<{ revision: number }, [string]>(
            "SELECT COALESCE(MAX(revision),0) AS revision FROM observation WHERE p=?",
          )
          .get(ref.partition)?.revision ?? 0,
      ) + 1;
    const observation = {
      sourceInstanceId: LINEAR,
      namespace: "team",
      itemId: workId.split(":")[3] ?? "",
      observedAtMs: atMs + 1,
      sourceRevision: revision,
      state: "open",
      title: `Tracker ${workId}`,
      workflowState: "in-progress",
      assignee,
      assigneeId,
    };
    db.run(
      `INSERT INTO observation (p,source,event_id,revision,binding,observed_ms,coverage,details)
       VALUES (?, 'tracker', ?, ?, ?, ?, 'complete', ?)`,
      [
        ref.partition,
        `trusted:${ref.item}`,
        revision,
        ref.item,
        atMs + 1,
        JSON.stringify({
          version: 1,
          trust: "trusted",
          coverage: "complete",
          observation,
        }),
      ],
    );
    const family = JSON.parse(row.family_revision) as Record<string, unknown>;
    family.assignee = { revision, trust: "trusted", coverage: "complete" };
    const presence = {
      ...(JSON.parse(row.presence) as Record<string, string>),
      assignee: assignee === null ? "null" : "value",
    };
    db.run(
      `UPDATE source_item SET assignee=?,family_revision=?,evidence_rev=?,presence=?
       WHERE p=? AND item=?`,
      [
        assignee,
        JSON.stringify(family),
        Number(row.evidence_rev) + 1,
        JSON.stringify(presence),
        ref.partition,
        ref.item,
      ],
    );
  });
}

/** Five issues and a pull request, newest first: 21, 20, the pull, 12, and two
 * that ended 2 and 20 days ago. */
async function openVariety(scratch: Scratch) {
  const hub = await openWork(scratch);
  const now = scratch.clock.now();
  await keepIssue(hub, at(20), now, {
    title: "Paint 70 walls",
    issueKey: "ENG-42",
    epicId: "EPIC-4",
    priority: 2,
    assignee: "person-9",
    workflowState: "queued",
    issueLabels: ["bug", "wip"],
  });
  await keepIssue(hub, at(21), now + 1, { issueKey: "21", priority: 1 });
  for (const [number, days] of [
    [30, 2],
    [31, 20],
  ] as const)
    await keepIssue(hub, at(number), now - days * DAY, {
      state: "closed",
      workflowState: "done",
      closedAtMs: now - days * DAY,
    });
  return hub;
}

test("each filter keeps the rows it names, and fields narrow each other", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openVariety(scratch);
  const now = scratch.clock.now();
  const cases: readonly [WorkListFilter, readonly string[]][] = [
    [{}, [at(21), at(20), PULL, ISSUE]],
    [{ repoIds: ["sample/widgets"] }, [at(21), at(20), PULL, ISSUE]],
    [{ repoIds: ["sample/secrets"] }, []],
    [{ hostIds: [HOST] }, []],
    [{ unclaimedOnly: true }, [at(21), at(20), PULL, ISSUE]],
    [{ issueKeys: ["eng-42", "ENG-4"] }, [at(20)]],
    [{ pullRefs: [{ prNumber: 7 }] }, [PULL]],
    [{ pullRefs: [{ repoId: "sample/other", prNumber: 7 }] }, []],
    [{ epicIds: ["EPIC-4"] }, [at(20)]],
    [{ workflowStates: ["queued", "done"] }, [at(20)]],
    [{ driveStates: ["driving"] }, []],
    [{ blockerKinds: ["review-needed", "hold"] }, [PULL]],
    [{ mergeReadiness: ["blocked"] }, [PULL]],
    [{ mergeReadiness: ["ready", "checking"] }, []],
    [{ assignees: ["person-9"] }, [at(20)]],
    // Only an item whose source said that nobody has it.
    [{ unassigned: true }, [ISSUE]],
    [{ authors: ["person-1"] }, [PULL]],
    [{ requestedReviewers: ["person-1"] }, []],
    [{ isDraft: true }, []],
    [{ isDraft: false }, [at(21), at(20), PULL, ISSUE]],
    [{ issueLabels: { any: ["bug", "x"] } }, [at(20), ISSUE]],
    [{ issueLabels: { all: ["bug", "wip"] } }, [at(20)]],
    [{ issueLabels: { none: ["wip"] } }, [at(21), PULL, ISSUE]],
    [{ pullLabels: { any: ["bug"] } }, []],
    [{ titleContains: "THE widget" }, [ISSUE]],
    [{ query: "widget" }, [PULL, ISSUE]],
    [{ query: "eng-4" }, [at(20)]],
    // A number is a pull request or an issue, and not a part of a title.
    [{ query: "#7" }, [PULL]],
    [{ query: "21" }, [at(21)]],
    [{ query: "widgets#21" }, [at(21)]],
    [{ query: "other/widgets#21" }, []],
    [{ updatedAfterMs: now }, [at(21), at(20)]],
    [{ updatedBeforeMs: now - 1 }, [PULL, ISSUE]],
    [{ closedAfterMs: now - 3 * DAY }, []],
    [{ includeRecentlyDone: true }, [at(21), at(20), PULL, ISSUE, at(30)]],
    [{ includeRecentlyDone: true, closedAfterMs: now - 3 * DAY }, [at(30)]],
    [{ issueLabels: { any: ["bug"] }, unassigned: true }, [ISSUE]],
  ];
  for (const [filter, ids] of cases) {
    const found = await listed(hub, { filter });
    expect([filter, found.ids]).toEqual([filter, [...ids]]);
    expect([filter, found.totalEstimate]).toEqual([filter, ids.length]);
  }
});

test("the order is the one asked for, with what a row does not say last", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openVariety(scratch);
  const unknown = [ISSUE, PULL];
  for (const [sort, ids] of [
    [
      ["priority asc", "workId asc"],
      [at(21), at(20), ...unknown],
    ],
    [
      ["priority desc", "workId asc"],
      [at(20), at(21), ...unknown],
    ],
    [["updatedAtMs asc"], [ISSUE, PULL, at(20), at(21)]],
    [
      ["prNumber desc", "updatedAtMs desc"],
      [PULL, at(21), at(20), ISSUE],
    ],
    [["workId desc"], [PULL, at(21), at(20), ISSUE]],
    // Nothing has either, so the work ID decides.
    [
      ["driveState asc", "closedAtMs desc"],
      [ISSUE, at(20), at(21), PULL],
    ],
  ] as const) {
    const terms = sort.map((term) => {
      const [field, direction] = term.split(" ");
      return { field, direction };
    });
    expect([sort, (await listed(hub, { sort: terms })).ids]).toEqual([
      sort,
      [...ids],
    ]);
  }
});

test("pages follow each other without a gap, and a cursor serves one query of one viewer", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openVariety(scratch);
  const sort = [{ field: "priority", direction: "desc" }];
  for (const query of [{}, { sort }]) {
    const whole = (await listed(hub, query)).ids;
    const pages: string[][] = [];
    let cursor: string | null | undefined;
    do {
      const page = await listed(hub, {
        ...query,
        limit: 1,
        ...(cursor ? { pageCursor: cursor } : {}),
      });
      expect([page.totalEstimate, page.hasMore]).toEqual([
        whole.length,
        pages.length + 1 < whole.length,
      ]);
      pages.push(page.ids);
      cursor = page.nextCursor;
    } while (cursor && pages.length < 10);
    expect(pages).toEqual(whole.map((id) => [id]));
  }

  const { nextCursor: pageCursor } = await listed(hub, { limit: 1 });
  // A row that leaves between two pages takes none of the others with it.
  await keepIssue(hub, at(21), scratch.clock.now() + 2, {
    state: "closed",
    closedAtMs: scratch.clock.now() + 2,
  });
  expect((await listed(hub, { pageCursor })).ids).toEqual([
    at(20),
    PULL,
    ISSUE,
  ]);
  const invalid = refused(400, "cursor-invalid");
  expect(await list(hub, { pageCursor, sort })).toEqual(invalid);
  expect(await list(hub, { pageCursor, filter: { query: "a" } })).toEqual(
    invalid,
  );
  expect(await list(hub, { pageCursor: "next" })).toEqual(invalid);
  const token = bearer(await cliToken(hub));
  expect(await list(hub, { pageCursor }, token)).toEqual(invalid);
  await hub.admin.allowViewer({ ...terms, capabilities: ["work.read"] });
  expect(await list(hub, { pageCursor })).toEqual(
    refused(403, "grant-changed"),
  );
});

test("a filter tells a viewer no more than the rows do", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openVariety(scratch);
  for (const filter of [
    { titleContains: "secret" },
    { query: "3" },
    { repoIds: ["sample/secrets"] },
  ])
    expect(await listed(hub, { filter })).toMatchObject({
      ids: [],
      totalEstimate: 0,
    });
  expect((await listed(hub)).ids).not.toContain(HIDDEN);

  const now = scratch.clock.now();
  storeWork(hub, (db) => {
    db.run(
      "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'lease-1',?,NULL,NULL,NULL,?)",
      [ISSUE, HOST, now + DAY, now],
    );
  });
  // The row says only that a host took it, so the filter does not tell when that
  // host is done either.
  const unclaimed = async () =>
    (await listed(hub, { filter: { unclaimedOnly: true } })).ids;
  expect(await unclaimed()).toEqual([at(21), at(20), PULL]);
  storeWork(hub, (db) => {
    db.run("UPDATE attempt SET terminal='aborted'");
  });
  expect(await unclaimed()).toEqual([at(21), at(20), PULL]);
  expect(await listed(hub, { filter: { hostIds: [HOST] } })).toMatchObject({
    ids: [],
    totalEstimate: 0,
  });
});

test("a row says that nobody has taken its work", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await keepPull(hub, scratch.clock.now());
  const { payload } = await list(hub);
  const { items } = payload as unknown as {
    items: readonly { readonly hostId?: string | null }[];
  };
  expect(items.map(({ hostId }) => hostId)).toEqual([null, null]);
});

test("the Hub refuses to judge a part of the work as if it were all", () => {
  const list = createRecoveredWorkList({
    storage: {
      openWorkItems: () => ({ items: [], total: 10_001, revision: 1 }),
      linkedItems: () => ({ links: [], unseenBlocker: false, published: [] }),
    },
    repositories: [],
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 1,
    now: () => 1,
  });
  const access = { repositories: [], visibleHostIds: [] } as never;
  expect(list({}, access)).toMatchObject({ ok: true });
  expect(list({ filter: { isDraft: true } }, access)).toMatchObject({
    ok: false,
    code: "hub-busy",
  });
});

test("Work search filters a large inventory before loading full work rows", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  storeWork(hub, (db) => {
    db.run(`WITH RECURSIVE issues(n) AS (
        VALUES(100) UNION ALL SELECT n+1 FROM issues WHERE n<4097
      )
      INSERT INTO source_item (p,item,source_kind,source_state,repo,issue_key,
        family_revision,evidence_rev,title,workflow,presence)
      SELECT 'tracker:linear', json_array('team', 'id-'||n), 'issue', 'open',
        CASE WHEN n<3434 THEN '1001' ELSE '1002' END, 'ENG-'||n,
        '{}', n, CASE WHEN n IN (100,101,4097) THEN 'Repair Éclairage' ELSE 'Issue '||n END,
        'backlogged', '{}' FROM issues`);
    db.run(
      `INSERT INTO event_record
      SELECT p,'trusted-confirmation',item,evidence_rev,'team',?, '{}'
      FROM source_item WHERE p='tracker:linear'`,
      [now],
    );
  });
  await keepPull(hub, now + 1, undefined, {
    closes: ["issue:linear:team:id-3429"],
  });
  const first = await listed(hub, {
    filter: { titleContains: "éCLAIRAGE" },
    limit: 1,
  });
  expect(first).toMatchObject({
    ids: ["issue:linear:team:id-100"],
    totalEstimate: 2,
    hasMore: true,
  });
  expect(
    await listed(hub, {
      filter: { titleContains: "éCLAIRAGE" },
      limit: 1,
      pageCursor: first.nextCursor,
    }),
  ).toMatchObject({ ids: ["issue:linear:team:id-101"], hasMore: false });
  expect((await listed(hub, { filter: { query: "ENG-3429" } })).ids).toEqual([
    "issue:linear:team:id-3429",
  ]);
  expect(
    (await listed(hub, { filter: { issueKeys: ["eng-3429"] } })).ids,
  ).toEqual([PULL, "issue:linear:team:id-3429"]);
});

test("the dashboard opens with more than 2,000 open items", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  storeWork(hub, (db) => {
    db.run(`WITH RECURSIVE issues(n) AS (
        VALUES(100) UNION ALL SELECT n+1 FROM issues WHERE n<2499
      )
      INSERT INTO source_item (p,item,source_kind,source_state,repo,issue_key,
        family_revision,evidence_rev,title,workflow,presence)
      SELECT 'tracker:linear', json_array('team', 'id-'||n), 'issue', 'open',
        '1001', 'ENG-'||n, '{}', n, 'Issue '||n, 'backlogged', '{}' FROM issues`);
  });
  const views = ["work", "merge", "inbox"];
  let total = 0;
  let pageCursor: string | null = null;
  do {
    const answer = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      asAlice,
      frame("viewer.snapshot", {
        views,
        limit: 200,
        ...(pageCursor ? { pageCursor } : {}),
      }),
    );
    expect(answer.status).toBe(200);
    const { rows, page } = answer.payload as unknown as {
      rows: readonly object[];
      page: { nextCursor: string | null };
    };
    total += rows.length;
    pageCursor = page.nextCursor;
  } while (pageCursor);
  // The issue and the pull request that every test Hub here has come on top.
  expect(total).toBe(2_402);
  expect(
    await listed(hub, { sort: [{ field: "priority", direction: "asc" }] }),
  ).toMatchObject({ totalEstimate: 2_402, hasMore: true });
});

test("Mine groups assigned work, dispatch and its pull requests within the grant", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openVariety(scratch);
  const now = scratch.clock.now();
  await hub.admin.allowViewer({
    ...terms,
    ...{
      workIdentities: [
        { source: FORGE, id: "alice" },
        { source: FORGE, id: "alice-secondary" },
        { source: "tracker", id: "stable-user" },
      ],
    },
  });
  for (const [number, title, assignee, workflowState] of [
    [40, "Mine with pull", "alice", "in-progress"],
    [41, "Mine queued", "alice", "queued"],
    [42, "Mine blocked", "alice", "blocked"],
    [43, "Someone else's work", "other", "in-progress"],
    [44, "Outside title", "alice", undefined],
    [45, "Hub ran this", undefined, undefined],
  ] as const) {
    await keepIssue(hub, at(number), now, {
      title,
      issueKey: String(number),
      ...(assignee ? { assignee } : {}),
      ...(workflowState ? { workflowState } : {}),
    });
  }
  await keepPull(hub, now, undefined, {
    facts: {
      prNumber: 8,
      author: "other",
      assignees: ["alice-secondary"],
    },
  });
  await keepPull(hub, now, undefined, {
    facts: {
      prNumber: 9,
      author: "automation-bot",
    },
  });
  await keepIssue(hub, at(46), now, {
    assignee: "alice",
    workflowState: "in-progress",
  });
  const hello = await ask(
    hub,
    "feed",
    "/feed/hello",
    { ...asAlice, "x-jig-work-identity": "1" },
    frame("viewer.hello", { clientKind: "browser", protocolVersions: [1] }),
  );
  expect(hello.payload).toHaveProperty("workIdentities");
  storeWork(hub, (db) => {
    db.run(`UPDATE source_item SET author='alice' WHERE pr_number=7`);
    db.run(`INSERT INTO source_item (p,item,source_kind,source_state,repo,issue_key,
      family_revision,evidence_rev,title,workflow,assignee,assignee_id,priority,presence)
      VALUES ('tracker:tracker','["team","47"]','issue','open','1001','TEAM-47','{}',12,
        'Tracker queued item','queued','Same name','stable-user',1,'{}')`);
    db.run(
      `INSERT INTO work_order (p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
      VALUES ('work',?, ?,1,1,1,'{"pickupPosition":0}')`,
      [at(41), at(41)],
    );
    db.run(
      `INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'opened-lease',1,NULL,NULL,'finished',1)`,
      [at(46), HOST],
    );
    db.run(
      `INSERT INTO effect VALUES ('work','publication',?,1,?,'forge.write',
      '{"action":"pr-open","repo":"sample/widgets"}','digest',1,'confirmed-applied',
      '{"appliedProof":{"forgeRecordId":"9"}}',1)`,
      [at(46), "a".repeat(32)],
    );
    db.run(
      `INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'lease',?,NULL,NULL,NULL,1)`,
      [at(45), HOST, now + 60_000],
    );
    db.run(`INSERT INTO item_edge VALUES ('repo:["github.com","1001"]','["pull",7]','closes',
        'tracker:github.com','["1001","40"]','["forge","1001","closing"]','1')`);
  });
  const expected = {
    active: [at(42), at(45)],
    pulls: [PULL, `pull:${FORGE}:1001:8`, `pull:${FORGE}:1001:9`],
    queue: [at(41), "issue:tracker:team:47"],
  };
  for (const [group, ids] of Object.entries(expected)) {
    const found = await list(hub, { filter: { group, workScope: "mine" } });
    expect(found).toMatchObject({
      status: 200,
      payload: {
        items: expect.arrayContaining(
          ids.map((workId) => expect.objectContaining({ workId })),
        ),
        groupCounts: { active: 2, pulls: 3, queue: 2 },
        page: { totalEstimate: ids.length },
      },
    });
  }
  expect(
    await listed(hub, {
      filter: { group: "queue", workScope: "mine" },
      sort: [{ field: "priority", direction: "asc" }],
    }),
  ).toMatchObject({ ids: expected.queue });
  expect(
    await list(hub, {
      filter: { group: "pulls", workScope: "mine", query: "Mine with pull" },
    }),
  ).toMatchObject({
    payload: { items: [expect.objectContaining({ workId: PULL })] },
  });
  expect(
    await list(hub, {
      filter: { group: "active", workScope: "mine", query: "Outside" },
    }),
  ).toMatchObject({
    status: 200,
    payload: {
      items: [],
      groupCounts: { active: 0, pulls: 0, queue: 0, outside: 1 },
    },
  });
  expect(
    await list(hub, {
      filter: { group: "outside", workScope: "mine", query: "Outside" },
    }),
  ).toMatchObject({
    status: 200,
    payload: { items: [expect.objectContaining({ workId: at(44) })] },
  });
  expect(
    await list(hub, { filter: { group: "active", workScope: "everyone" } }),
  ).toMatchObject({
    payload: { page: { totalEstimate: 3 } },
  });
  const legacy = (await list(hub)).payload;
  expect(legacy).not.toHaveProperty("groupCounts");
  const assignedPull = `pull:${FORGE}:1001:8`;
  expect(
    (legacy as unknown as Listed).items.find(
      ({ workId }) => workId === assignedPull,
    ),
  ).not.toHaveProperty("assignees");
  const optedIn = await ask(
    hub,
    "feed",
    "/feed/work/list",
    { ...asAlice, "x-jig-work-identity": "1" },
    frame("work.list", { filter: { group: "pulls" } }),
  );
  expect(optedIn.payload).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({
        workId: assignedPull,
        assignees: ["alice-secondary"],
      }),
    ]),
  });
  const started = (legacy as unknown as Listed).items.find(
    ({ workId }) => workId === at(45),
  );
  expect(started).toMatchObject({
    state: "running",
    reason: "Attempt 1 is running.",
  });
  expect(started).not.toHaveProperty("hostId");
  await hub.admin.allowViewer({ ...terms, forgeLogins: { sample: "alice" } });
  expect(
    await listed(hub, { filter: { group: "pulls", workScope: "mine" } }),
  ).toMatchObject({
    ids: expect.arrayContaining([PULL, `pull:${FORGE}:1001:9`]),
  });
  expect(
    (await listed(hub, { filter: { group: "pulls", workScope: "mine" } })).ids,
  ).not.toContain(`pull:${FORGE}:1001:8`);
  expect((await listed(hub, { filter: { group: "queue" } })).ids).toEqual([
    at(41),
  ]);
});

test("an issue stays in Work when its linked pull request is outside the chosen view", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  await hub.admin.allowViewer({
    ...terms,
    repositories: ["sample/widgets", "sample/secrets"],
    workIdentities: [{ source: FORGE, id: "alice" }],
  });
  const teammateIssue = at(55);
  const crossRepositoryIssue = at(56);
  for (const id of [teammateIssue, crossRepositoryIssue]) {
    await keepIssue(hub, id, now, {
      assignee: "alice",
      workflowState: "in-progress",
    });
  }
  await keepPull(hub, now, undefined, {
    facts: { author: "teammate", prNumber: 8 },
    closes: [teammateIssue],
  });
  await keepPull(hub, now, undefined, {
    facts: { author: "alice", prNumber: 9 },
    repository: SECRETS,
    closes: [crossRepositoryIssue],
  });
  expect((await listed(hub, { filter: { group: "active" } })).ids).toEqual([
    teammateIssue,
  ]);
  expect(
    (
      await listed(hub, {
        filter: { group: "active", repoIds: ["sample/widgets"] },
      })
    ).ids,
  ).toEqual([teammateIssue, crossRepositoryIssue]);
});

test("Mine drops a GitHub issue once a complete read gives it to several other people", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: FORGE, id: "alice" }],
  });
  const cases = [
    [50, "active", "in-progress"],
    [51, "queue", "queued"],
  ] as const;
  const listedIn = async (group: string, workScope: string) =>
    (await listed(hub, { filter: { group, workScope } })).ids;
  for (const [number, group, workflowState] of cases) {
    await keepIssue(hub, at(number), now, {
      title: `Shared later ${number}`,
      assignee: "alice",
      assignees: ["alice"],
      workflowState,
    });
    expect(await listedIn(group, "mine")).toContain(at(number));
    // The GitHub reader states no single assignee when several share an
    // issue, and calls that read partial.
    await keepIssue(
      hub,
      at(number),
      now + 1_000,
      {
        title: `Shared later ${number}`,
        assignees: ["bob", "carol"],
        workflowState,
      },
      "partial",
    );
    expect(await listedIn(group, "mine")).not.toContain(at(number));
    expect(await listedIn(group, "everyone")).toContain(at(number));
  }
});

test("opening repairs tracker assignee ids an older release left behind", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  expect(await hub.hub.addPartition(trackerPartition(LINEAR))).toEqual({
    ok: true,
    changed: true,
  });
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: LINEAR, id: "alice-id" }],
  });
  const reassigned = linearAt(47);
  const removed = linearAt(48);
  const consistent = linearAt(49);
  const github = at(70);
  await keepTrackerIssue(hub, reassigned, now, "Alice", "alice-id");
  await keepTrackerIssue(hub, removed, now, "Bob", "bob-id");
  await keepTrackerIssue(hub, consistent, now, "Alice", "alice-id");
  await keepIssue(hub, github, now, {
    assignee: "alice",
    workflowState: "in-progress",
  });
  await hub.restart(0, "reconcile", () => {
    changeAssigneeThroughOlderRelease(
      hub,
      reassigned,
      now + 1_000,
      "Bob",
      "bob-id",
    );
    changeAssigneeThroughOlderRelease(hub, removed, now + 2_000, null, null);
  });
  storeWork(hub, (db) => {
    expect(
      db
        .query<{ item: string; assignee_id: string | null }, []>(
          "SELECT item,assignee_id FROM source_item WHERE p='tracker:linear' ORDER BY item",
        )
        .all(),
    ).toEqual([
      { item: '["team","47"]', assignee_id: "bob-id" },
      { item: '["team","48"]', assignee_id: null },
      { item: '["team","49"]', assignee_id: "alice-id" },
    ]);
    const githubRef = sourceItemOf(github);
    if (!githubRef) throw new Error(`no GitHub item: ${github}`);
    const row = db
      .query<{ assignee_id: string | null }, [string, string]>(
        "SELECT assignee_id FROM source_item WHERE p=? AND item=?",
      )
      .get(githubRef.partition, githubRef.item);
    expect(row?.assignee_id ?? null).toBeNull();
  });
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: LINEAR, id: "bob-id" }],
  });
  expect(
    (await listed(hub, { filter: { group: "active", workScope: "mine" } })).ids,
  ).toEqual([reassigned]);
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: LINEAR, id: "alice-id" }],
  });
  expect(
    (await listed(hub, { filter: { group: "active", workScope: "mine" } })).ids,
  ).toEqual([consistent]);
  await hub.admin.allowViewer({
    ...terms,
    forgeLogins: { sample: "alice" },
  });
  expect(
    (await listed(hub, { filter: { group: "active", workScope: "mine" } })).ids,
  ).toContain(github);
});

test("provisioning repairs a stale tracker assignee id before the Hub starts", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const now = scratch.clock.now();
  expect(await hub.hub.addPartition(trackerPartition(LINEAR))).toEqual({
    ok: true,
    changed: true,
  });
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: LINEAR, id: "alice-id" }],
  });
  const item = linearAt(50);
  await keepTrackerIssue(hub, item, now, "Alice", "alice-id");
  await hub.restart(0, "reconcile", () => {
    changeAssigneeThroughOlderRelease(hub, item, now + 1_000, "Bob", "bob-id");
    provision(hub.config);
    storeWork(hub, (db) => {
      expect(
        db
          .query<{ assignee_id: string | null }, [string, string]>(
            "SELECT assignee_id FROM source_item WHERE p=? AND item=?",
          )
          .get("tracker:linear", '["team","50"]')?.assignee_id,
      ).toBe("bob-id");
    });
  });
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: LINEAR, id: "alice-id" }],
  });
  expect(
    (await listed(hub, { filter: { group: "active", workScope: "mine" } })).ids,
  ).not.toContain(item);
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: LINEAR, id: "bob-id" }],
  });
  expect(
    (await listed(hub, { filter: { group: "active", workScope: "mine" } })).ids,
  ).toEqual([item]);
});

test("the hello names every Work account a valid grant gives, and no grant gives more than it can name", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const stated = (count: number) =>
    Array.from({ length: count }, (_, n) => ({ source: FORGE, id: `me-${n}` }));
  const hello = async () =>
    await ask(
      hub,
      "feed",
      "/feed/hello",
      { ...asAlice, "x-jig-work-identity": "1" },
      frame("viewer.hello", { clientKind: "browser", protocolVersions: [1] }),
    );
  const named = async () => {
    const answer = await hello();
    expect(answer).toMatchObject({ status: 200 });
    return (answer.payload as { workIdentities?: unknown[] }).workIdentities;
  };
  // Stated accounts and the grant's forge login together may not pass 32.
  await expect(
    hub.admin.allowViewer({
      ...terms,
      forgeLogin: "alice-login",
      workIdentities: stated(32),
    }),
  ).rejects.toThrow();
  await hub.admin.allowViewer({
    ...terms,
    forgeLogin: "alice-login",
    workIdentities: stated(31),
  });
  expect(await named()).toHaveLength(32);
  // An older grant states none, and names a login for each of 33 owners.
  const owners = Array.from({ length: 33 }, (_, n) => `owner-${n}`);
  await hub.admin.allowViewer({
    ...terms,
    repositories: [...terms.repositories, ...owners.map((o) => `${o}/repo`)],
    forgeLogins: Object.fromEntries(owners.map((o) => [o, `${o}-login`])),
  });
  expect(await named()).toHaveLength(32);
});
