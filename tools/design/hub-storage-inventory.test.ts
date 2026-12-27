import { expect, test } from "bun:test";
import {
  type HubStorage,
  type InventoryDeletion,
  type InventoryPage,
  type InventoryScope,
  inventoryTarget,
  openHubStorage,
  type StorageRefusal,
} from "../../packages/hub/src/storage/index.ts";
import { accepted, fixture, unchanged } from "./hub-storage-fixture.ts";
import {
  delivery,
  issue,
  issueRead,
  pull,
  pullRead,
  readNow,
} from "./hub-storage-read-fixture.ts";

const refused = (code: Exclude<StorageRefusal, "busy">) =>
  ({ ok: false, code }) as const;
const start = {
  partition: issue.partition,
  scope: { kind: "issues", namespace: "team" },
  scanBoundaryId: "boundary",
  grantRevision: 3,
  nowMs: 10_000,
} as const;
const expiresAtMs = start.nowMs + 15 * 60_000;
const key = (itemId: string) => `["team","${itemId}"]`;

function page(
  pageSeq: number,
  presentIds: readonly string[],
  rest: Partial<InventoryPage> = {},
): InventoryPage {
  return {
    partition: start.partition,
    scanBoundaryId: start.scanBoundaryId,
    grantRevision: start.grantRevision,
    pageSeq,
    complete: false,
    presentIds,
    nowMs: 11_000,
    ...rest,
  };
}

const last = (pageSeq: number, presentIds: readonly string[]) =>
  page(pageSeq, presentIds, { totalPages: pageSeq, complete: true });

function seed(store: HubStorage, ids: readonly string[]) {
  for (const itemId of ids)
    readNow(store, { ...issue, target: key(itemId) }, [
      issueRead({ itemId, issueLabels: ["kept"] }, "repository"),
    ]);
}

function deletion(
  store: HubStorage,
  itemId: string,
  rest: Partial<InventoryDeletion> = {},
): InventoryDeletion {
  const { partition, scanBoundaryId, grantRevision } = start;
  return {
    partition,
    scanBoundaryId,
    grantRevision,
    item: key(itemId),
    captured: store.captureSourceTarget({ partition, target: key(itemId) }),
    verifiedAtMs: 12_000,
    nowMs: 12_500,
    ...rest,
  };
}

const items = (store: HubStorage) =>
  store.boundSourceItems(start.partition, {
    repositoryIds: ["repository"],
    limit: 100,
  }).items;
const marks = (store: HubStorage) =>
  items(store).map((row) => [row.item, row.verification]);
const candidates = (store: HubStorage, limit = 10, after?: string) =>
  store
    .inventoryDeletionCandidates(
      start.partition,
      start.scanBoundaryId,
      limit,
      after,
    )
    .map(({ sourceId }) => sourceId);

test("a complete scan deletes only the rows a direct read confirmed absent", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  seed(store, ["a", "b", "c", "d"]);
  // An item outside the namespace is outside the scan.
  const { namespace: _, ...unscoped } = issueRead({ itemId: "a" }).observation;
  readNow(store, { ...issue, target: '[null,"a"]' }, [
    {
      kind: "tracker",
      observation: unscoped,
      verifiedRepositoryId: "repository",
    },
  ]);
  expect(store.startInventoryScan(start)).toEqual(accepted);
  expect(store.inventoryScan(start.partition, "boundary")).toEqual({
    partition: start.partition,
    scope: start.scope,
    scanBoundaryId: "boundary",
    grantRevision: 3,
    issuedTo: null,
    baselineEvidenceRevision: 6,
    issuedAtMs: start.nowMs,
    expiresAtMs,
    pagesReceived: 0,
    totalPages: null,
    complete: false,
    completedAtMs: null,
    settling: null,
    rest: null,
  });
  expect(store.recordInventoryPage(page(1, ["a"]))).toEqual(accepted);
  expect(candidates(store)).toEqual([]);
  expect(store.recordInventoryPage(last(2, ["b", "unseen-before"]))).toEqual(
    accepted,
  );
  expect(store.inventoryScan(start.partition, "boundary")).toMatchObject({
    pagesReceived: 2,
    totalPages: 2,
    complete: true,
    completedAtMs: 11_000,
    settling: null,
  });
  expect(
    store.inventoryDeletionCandidates(start.partition, "boundary", 10),
  ).toEqual([
    {
      partition: start.partition,
      item: key("c"),
      target: key("c"),
      sourceId: "c",
      evidenceRevision: 3,
    },
    {
      partition: start.partition,
      item: key("d"),
      target: key("d"),
      sourceId: "d",
      evidenceRevision: 4,
    },
  ]);
  expect(candidates(store, 1)).toEqual(["c"]);
  expect(candidates(store, 1, key("c"))).toEqual(["d"]);
  expect(marks(store)).toEqual([
    [key("a"), "current"],
    [key("b"), "current"],
    [key("c"), "stale-unverified"],
    [key("d"), "stale-unverified"],
    ['[null,"a"]', "current"],
  ]);
  // Earlier reads of both candidates failed. Only the settled one is closed.
  const unread = (itemId: string) =>
    ({
      partition: start.partition,
      target: key(itemId),
      reason: "quota-wait",
      holdUntilAtMs: null,
      observedAtMs: 11_500,
    }) as const;
  for (const itemId of ["c", "d"])
    expect(store.recordCoverageGap(unread(itemId))).toEqual(accepted);
  const confirm = deletion(store, "c");
  expect(store.confirmInventoryDeletion(confirm)).toEqual(accepted);
  expect(store.openCoverageGaps(start.partition, 10)).toEqual([unread("d")]);
  expect(store.confirmInventoryDeletion(confirm)).toEqual(unchanged);
  // The candidate nobody confirmed stays, marked.
  expect(candidates(store)).toEqual(["d"]);
  expect(marks(store)).toContainEqual([key("d"), "stale-unverified"]);
  expect(items(store)).toHaveLength(4);
  expect(
    f.db.query("SELECT COUNT(*) FROM item_facet WHERE item=?").values(key("c")),
  ).toEqual([[0]]);
  // The removal reaches the work partition, and asks for no reread.
  expect(store.captureSourceTarget(confirm.captured).watermark).toBe(
    confirm.captured.watermark + 1,
  );
  expect(store.pendingSourceRefreshes(start.partition, 10, 20_000)).toEqual([]);
  const marker = f.db
    .query<{ entity: string; body: string }, []>(
      "SELECT entity,body FROM event_record WHERE family='inventory-deletion'",
    )
    .all()
    .map(({ entity, body }) => ({ entity, ...JSON.parse(body) }));
  expect(marker).toEqual([
    {
      version: 1,
      entity: key("c"),
      scanBoundaryId: "boundary",
      grantRevision: 3,
      sourceRevision: 900,
      evidenceRevision: 3,
      verifiedAtMs: 12_000,
      hubVerificationDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    },
  ]);
});

test("a scan that fails is a gap of its scope until one completes", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  const failed = (scope: InventoryScope, observedAtMs: number) =>
    ({
      partition: start.partition,
      target: inventoryTarget(scope),
      reason: "quota-wait",
      holdUntilAtMs: null,
      observedAtMs,
    }) as const;
  expect(inventoryTarget({ kind: "pulls" })).toBe('["inventory","pulls"]');
  const other = failed({ kind: "issues", namespace: null }, 9_100);
  expect(other.target).toBe('["inventory","issues",null]');
  const gap = failed(start.scope, 9_000);
  expect(gap.target).toBe('["inventory","issues","team"]');
  const gaps = () => store.openCoverageGaps(start.partition, 10);
  expect(store.recordCoverageGap(gap)).toEqual(accepted);
  expect(store.recordCoverageGap(other)).toEqual(accepted);
  // A scope is no target a single read could answer.
  expect(store.pendingSourceRefreshes(start.partition, 10, 20_000)).toEqual([]);
  expect(store.startInventoryScan(start)).toEqual(accepted);
  expect(store.recordInventoryPage(page(1, []))).toEqual(accepted);
  expect(gaps()).toEqual([gap, other]);
  expect(store.recordInventoryPage(last(2, []))).toEqual(accepted);
  expect(gaps()).toEqual([other]);
  expect(store.recordCoverageGap({ ...gap, observedAtMs: 10_500 })).toEqual(
    unchanged,
  );
  expect(gaps()).toEqual([other]);
});

const interruptions: [string, (store: HubStorage) => void][] = [
  [
    "a missing page",
    (store) => {
      expect(store.recordInventoryPage(page(1, ["a"]))).toEqual(accepted);
      expect(store.recordInventoryPage(last(3, []))).toEqual(
        refused("stale-revision"),
      );
    },
  ],
  [
    "a total that names more pages",
    (store) => {
      expect(
        store.recordInventoryPage(
          page(1, ["a"], { totalPages: 2, complete: true }),
        ),
      ).toEqual(refused("stale-revision"));
    },
  ],
  [
    "a total that changes between pages",
    (store) => {
      expect(
        store.recordInventoryPage(page(1, ["a"], { totalPages: 3 })),
      ).toEqual(accepted);
      expect(store.recordInventoryPage(last(2, []))).toEqual(
        refused("stale-revision"),
      );
    },
  ],
  [
    "an enumeration that never completed",
    (store) => {
      expect(
        store.recordInventoryPage(page(1, ["a"], { totalPages: 1 })),
      ).toEqual(accepted);
    },
  ],
  [
    "a boundary that expired before the last page",
    (store) => {
      expect(store.recordInventoryPage(page(1, ["a"]))).toEqual(accepted);
      expect(
        store.recordInventoryPage({ ...last(2, []), nowMs: expiresAtMs }),
      ).toEqual(refused("scan-boundary-expired"));
    },
  ],
  [
    "a grant that changed between pages",
    (store) => {
      expect(store.recordInventoryPage(page(1, ["a"]))).toEqual(accepted);
      expect(
        store.recordInventoryPage({ ...last(2, []), grantRevision: 4 }),
      ).toEqual(refused("grant-stale"));
    },
  ],
];

test.each(interruptions)("%s deletes nothing", (_name, interrupt) => {
  using f = fixture();
  using store = openHubStorage(f.config);
  seed(store, ["a", "b"]);
  const before = items(store);
  expect(store.startInventoryScan(start)).toEqual(accepted);
  interrupt(store);
  expect(candidates(store)).toEqual([]);
  expect(store.confirmInventoryDeletion(deletion(store, "b"))).toEqual(
    refused("stale-revision"),
  );
  expect(items(store)).toEqual(before);
});

test("a completed scan still refuses every deletion it cannot prove", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  seed(store, ["a", "b", "c", "d", "e"]);
  expect(store.startInventoryScan(start)).toEqual(accepted);
  expect(store.recordInventoryPage(last(1, ["a"]))).toEqual(accepted);
  const tries = (itemId: string, rest: Partial<InventoryDeletion> = {}) =>
    store.confirmInventoryDeletion(deletion(store, itemId, rest));
  expect(tries("b", { scanBoundaryId: "other" })).toEqual(refused("not-found"));
  expect(tries("b", { grantRevision: 4 })).toEqual(refused("grant-stale"));
  expect(tries("b", { nowMs: expiresAtMs })).toEqual(
    refused("scan-boundary-expired"),
  );
  // Read before the scan finished, so it proves nothing about the gap.
  expect(tries("b", { verifiedAtMs: 10_999 })).toEqual(
    refused("stale-evidence"),
  );
  expect(tries("b", { verifiedAtMs: 12_501 })).toEqual(
    refused("stale-evidence"),
  );
  // The scan saw this one.
  expect(tries("a")).toEqual(refused("stale-evidence"));
  // A newer row: something read it after the scan began.
  readNow(store, { ...issue, target: key("c") }, [
    issueRead({ itemId: "c" }, "repository"),
  ]);
  expect(tries("c")).toEqual(refused("stale-evidence"));
  // A delivery landed between the direct read and its write.
  const read = deletion(store, "d");
  expect(
    store.recordWebhookDelivery(
      delivery({ ...issue, target: key("d") }, "touched"),
    ),
  ).toEqual(accepted);
  expect(store.confirmInventoryDeletion(read)).toEqual(
    refused("stale-evidence"),
  );
  expect(() =>
    tries("b", { captured: store.captureSourceTarget(issue) }),
  ).toThrow(expect.objectContaining({ code: "invalid-input" }));
  // An item outside the scope is never this scan's to delete.
  expect(
    store.confirmInventoryDeletion({
      ...deletion(store, "b"),
      item: '["other","b"]',
      captured: store.captureSourceTarget({
        ...issue,
        target: '["other","b"]',
      }),
    }),
  ).toEqual(refused("stale-evidence"));
  expect(marks(store)).toEqual([
    [key("a"), "current"],
    [key("b"), "stale-unverified"],
    [key("c"), "current"],
    [key("d"), "stale-unverified"],
    [key("e"), "stale-unverified"],
  ]);
});

const settle = (store: HubStorage, scanBoundaryId: string = "boundary") =>
  store.settleInventoryScan({
    partition: start.partition,
    scanBoundaryId,
    nowMs: expiresAtMs + 1,
  });

test.each([
  ["many rows", 450, 0, [200, 400, 450]],
  ["large rows", 9, 1_000_000, [4, 8, 9]],
] as const)(
  "a whole scan settles %s in parts that each fit one write",
  (_name, count, size, parts) => {
    using f = fixture();
    using store = openHubStorage(f.config);
    const ids = Array.from({ length: count }, (_, id) => `i${1_000 + id}`);
    for (const itemId of ["here", ...ids])
      readNow(store, { ...issue, target: key(itemId) }, [
        issueRead({ itemId }, "repository"),
      ]);
    if (size > 0)
      f.db
        .query(
          "UPDATE source_item SET title=? WHERE json_extract(item,'$[1]')<>'here'",
        )
        .run("x".repeat(size));
    const unverified = () =>
      f.db
        .query<{ rows: number }, []>(
          "SELECT COUNT(*) AS rows FROM source_item WHERE json_extract(presence,'$.item') IS NOT NULL",
        )
        .get()?.rows;
    const open = () =>
      store
        .openInventoryScans(start.partition, expiresAtMs + 1)
        .map(({ scanBoundaryId, settling }) => [scanBoundaryId, settling]);
    store.startInventoryScan(start);
    expect(store.recordInventoryPage(last(1, ["here"]))).toEqual(accepted);
    expect(unverified()).toBe(parts[0]);
    expect(open()).toEqual([["boundary", "mark"]]);
    for (const total of parts.slice(1)) {
      expect(settle(store)).toEqual(accepted);
      expect(unverified()).toBe(total);
    }
    expect(settle(store)).toEqual(unchanged);
    expect(open()).toEqual([]);
    expect(settle(store, "unknown")).toEqual(refused("not-found"));
  },
);

test("a scan that began earlier and ends later changes no row", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  seed(store, ["a", "b"]);
  store.startInventoryScan(start);
  store.startInventoryScan({ ...start, scanBoundaryId: "later" });
  const later = { scanBoundaryId: "later" };
  expect(store.recordInventoryPage({ ...last(1, ["a"]), ...later })).toEqual(
    accepted,
  );
  const settled = [
    [key("a"), "current"],
    [key("b"), "stale-unverified"],
  ];
  expect(marks(store)).toEqual(settled);
  expect(store.recordInventoryPage(last(1, ["b"]))).toEqual(accepted);
  expect(marks(store)).toEqual(settled);
});

test("a scan's deletions end when a later scan of its scope is whole", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  seed(store, ["a", "b"]);
  store.startInventoryScan(start);
  store.startInventoryScan({ ...start, scanBoundaryId: "later" });
  store.recordInventoryPage(last(1, ["a"]));
  expect(candidates(store)).toEqual(["b"]);
  const absent = deletion(store, "b");
  store.recordInventoryPage({
    ...last(1, ["a", "b"]),
    scanBoundaryId: "later",
  });
  expect(store.confirmInventoryDeletion(absent)).toEqual(
    refused("stale-evidence"),
  );
  expect(candidates(store)).toEqual([]);
  expect(marks(store)).toEqual([
    [key("a"), "current"],
    [key("b"), "current"],
  ]);
});

test("a scan that could not end within its page limit is refused at once", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  store.startInventoryScan(start);
  for (const input of [
    page(1, [], { totalPages: 1_001 }),
    page(1_000, []),
    last(1_001, []),
  ])
    expect(() => store.recordInventoryPage(input)).toThrow(
      expect.objectContaining({ code: "invalid-input" }),
    );
  // Only its place in the scan is wrong with this one.
  expect(store.recordInventoryPage(last(1_000, []))).toEqual(
    refused("stale-revision"),
  );
});

test("a repeated page may leave out the total it was kept with", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  store.startInventoryScan(start);
  store.recordInventoryPage(page(1, ["a"], { totalPages: 3 }));
  expect(store.recordInventoryPage(page(2, ["b"]))).toEqual(accepted);
  expect(store.recordInventoryPage(page(2, ["b"]))).toEqual(unchanged);
  expect(store.recordInventoryPage(page(2, ["b"], { totalPages: 4 }))).toEqual(
    refused("revision-conflict"),
  );
});

test("pages repeat harmlessly and never extend or rewrite a boundary", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.recordInventoryPage(page(1, []))).toEqual(refused("not-found"));
  expect(store.startInventoryScan(start)).toEqual(accepted);
  expect(store.startInventoryScan({ ...start, nowMs: 20_000 })).toEqual(
    unchanged,
  );
  expect(store.inventoryScan(start.partition, "boundary")?.expiresAtMs).toBe(
    expiresAtMs,
  );
  expect(store.startInventoryScan({ ...start, grantRevision: 4 })).toEqual(
    refused("revision-conflict"),
  );
  expect(store.recordInventoryPage(page(2, []))).toEqual(
    refused("stale-revision"),
  );
  expect(store.recordInventoryPage(page(1, ["a", "b"]))).toEqual(accepted);
  expect(store.recordInventoryPage(page(1, ["a", "b"]))).toEqual(unchanged);
  expect(store.recordInventoryPage(page(1, ["a"]))).toEqual(
    refused("revision-conflict"),
  );
  expect(store.recordInventoryPage(last(2, ["c"]))).toEqual(accepted);
  expect(store.recordInventoryPage(last(2, ["c"]))).toEqual(unchanged);
  expect(store.recordInventoryPage(last(3, ["d"]))).toEqual(
    refused("stale-revision"),
  );
  for (const input of [
    page(
      3,
      Array.from({ length: 501 }, (_, id) => String(id)),
    ),
    page(3, [""]),
    page(3, ["a", "a"]),
    page(0, []),
  ])
    expect(() => store.recordInventoryPage(input)).toThrow(
      expect.objectContaining({ code: "invalid-input" }),
    );
  expect(() =>
    store.startInventoryScan({ ...start, scope: { kind: "pulls" } }),
  ).toThrow(expect.objectContaining({ code: "invalid-input" }));
  expect(store.inventoryScan(start.partition, "unknown")).toBeUndefined();
});

test("a pull scan compares pull numbers and an item seen again is current", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  for (const prNumber of [7, 12])
    readNow(store, { ...pull, target: `["pull",${prNumber}]` }, [
      pullRead({ prNumber }),
    ]);
  const scan = (scanBoundaryId: string, presentIds: string[]) => {
    const boundary = {
      partition: pull.partition,
      scanBoundaryId,
      grantRevision: 1,
    };
    expect(
      store.startInventoryScan({
        ...boundary,
        scope: { kind: "pulls" },
        nowMs: 10_000,
      }),
    ).toEqual(accepted);
    expect(
      store.recordInventoryPage({
        ...boundary,
        pageSeq: 1,
        totalPages: 1,
        complete: true,
        presentIds,
        nowMs: 10_100,
      }),
    ).toEqual(accepted);
    return store
      .inventoryDeletionCandidates(pull.partition, scanBoundaryId, 10)
      .map(({ sourceId, item }) => [sourceId, item]);
  };
  const verification = () =>
    store.sourceItem(pull.partition, '["pull",12]')?.verification;
  expect(scan("first", ["7"])).toEqual([["12", '["pull",12]']]);
  expect(verification()).toBe("stale-unverified");
  // Only a trusted source settles it: a connector's claim does not.
  expect(
    store.recordSourceObservation({
      kind: "forge",
      trust: "connector",
      coverage: "complete",
      repositoryId: "repository",
      observation: {
        ...pullRead({ prNumber: 12, title: "Claim" }).observation,
        sourceRevision: 1,
      },
    }),
  ).toEqual(accepted);
  expect(verification()).toBe("stale-unverified");
  expect(scan("second", ["7", "12"])).toEqual([]);
  expect(verification()).toBe("current");
  expect(scan("third", ["7"])).toEqual([["12", '["pull",12]']]);
  readNow(store, { ...pull, target: '["pull",12]' }, [
    pullRead({ prNumber: 12 }),
  ]);
  expect(verification()).toBe("current");
});

test("a deletion retracts the item's own links and leaves the others'", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  for (const [itemId, issueId] of [
    ["a", "b"],
    ["b", "a"],
  ] as const)
    readNow(store, { ...issue, target: key(itemId) }, [
      issueRead(
        {
          itemId,
          blockedBy: [
            {
              trackerInstanceId: "tracker",
              namespace: "team",
              issueId,
              issueKey: issueId,
            },
          ],
        },
        "repository",
      ),
    ]);
  const links = () =>
    store
      .sourceLinks(start.partition, key("a"))
      .map(({ direction, peer }) => [direction, peer.item]);
  expect(links()).toEqual([
    ["outgoing", key("b")],
    ["incoming", key("b")],
  ]);
  expect(store.startInventoryScan(start)).toEqual(accepted);
  expect(store.recordInventoryPage(last(1, ["a"]))).toEqual(accepted);
  expect(store.confirmInventoryDeletion(deletion(store, "b"))).toEqual(
    accepted,
  );
  expect(links()).toEqual([["outgoing", key("b")]]);
});

test("a late claim cannot bring back an item a read confirmed absent", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  seed(store, ["a", "b"]);
  expect(store.startInventoryScan(start)).toEqual(accepted);
  expect(store.recordInventoryPage(last(1, ["a"]))).toEqual(accepted);
  expect(store.confirmInventoryDeletion(deletion(store, "b"))).toEqual(
    accepted,
  );
  const claim = (observedAtMs: number, sourceRevision: number) =>
    store.recordSourceObservation({
      kind: "tracker",
      trust: "connector",
      coverage: "complete",
      observation: {
        ...issueRead({ itemId: "b", observedAtMs }).observation,
        sourceRevision,
      },
    });
  const row = () => store.sourceItem(issue.partition, key("b"));
  expect(claim(12_000, 1)).toEqual(accepted);
  expect(row()).toBeUndefined();
  expect(claim(12_001, 2)).toEqual(accepted);
  expect(row()).toMatchObject({
    repositoryId: null,
    families: { state: { trust: "connector" } },
  });
  // A read that finds it again restores the item.
  readNow(store, { ...issue, target: key("b") }, [
    issueRead({ itemId: "b" }, "repository"),
  ]);
  expect(row()).toMatchObject({ repositoryId: "repository" });
});

const resumable = { ...start, resumable: true };
const unfinished = (store: HubStorage, nowMs = 12_000) =>
  store.unfinishedInventoryScan(start.partition, start.scope, nowMs);
const rest = (after: string | null) =>
  ({ step: "scope", cursor: null, after }) as const;

test("an interrupted scan goes on under a new boundary with its first baseline", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  seed(store, ["a", "b", "gone"]);
  expect(store.startInventoryScan(resumable)).toEqual(accepted);
  expect(unfinished(store)).toMatchObject({ rest: rest(null), next: null });
  expect(
    store.recordInventoryPage(page(1, ["a"], { next: "cursor-2" })),
  ).toEqual(accepted);
  expect(unfinished(store)).toMatchObject({
    scan: { scanBoundaryId: "boundary", pagesReceived: 1, complete: false },
    next: "cursor-2",
  });
  const first = store.inventoryScan(start.partition, "boundary");
  // Known only since the scan began, so the scan cannot miss it.
  seed(store, ["later"]);
  const renewal = {
    partition: start.partition,
    scanBoundaryId: "boundary",
    renewedBoundaryId: "renewed",
    nowMs: expiresAtMs,
  };
  expect(store.renewInventoryScan(renewal)).toEqual(accepted);
  expect(store.renewInventoryScan(renewal)).toEqual(
    refused("revision-conflict"),
  );
  expect(unfinished(store, expiresAtMs)).toMatchObject({
    scan: {
      scanBoundaryId: "renewed",
      baselineEvidenceRevision: first?.baselineEvidenceRevision,
      expiresAtMs: expiresAtMs + 15 * 60_000,
      pagesReceived: 1,
    },
    next: "cursor-2",
  });
  // The first boundary has ended for good.
  expect(
    store.recordInventoryPage({ ...last(2, []), nowMs: expiresAtMs }),
  ).toEqual(refused("scan-boundary-expired"));
  const renewed = { scanBoundaryId: "renewed", nowMs: expiresAtMs };
  expect(store.recordInventoryPage({ ...last(2, ["b"]), ...renewed })).toEqual(
    accepted,
  );
  expect(marks(store)).toEqual([
    [key("a"), "current"],
    [key("b"), "current"],
    [key("gone"), "stale-unverified"],
    [key("later"), "current"],
  ]);
  const ends = { partition: start.partition, ...renewed };
  expect(store.recordInventoryRest({ ...ends, rest: rest("a") })).toEqual(
    accepted,
  );
  expect(unfinished(store, expiresAtMs)).toMatchObject({
    scan: { complete: true },
    rest: rest("a"),
  });
  expect(
    store.recordInventoryRest({ ...ends, rest: null, done: true }),
  ).toEqual(accepted);
  expect(unfinished(store, expiresAtMs)).toBeUndefined();
  // Nothing brings the place of a scan back that is done.
  expect(store.recordInventoryRest({ ...ends, rest: rest("a") })).toEqual(
    refused("revision-conflict"),
  );
});

test("only the last resumable scan of a scope goes on, and for a day", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  expect(store.startInventoryScan(start)).toEqual(accepted);
  expect(unfinished(store)).toBeUndefined();
  for (const scanBoundaryId of ["one", "two"])
    expect(store.startInventoryScan({ ...resumable, scanBoundaryId })).toEqual(
      accepted,
    );
  expect(unfinished(store)?.scan.scanBoundaryId).toBe("two");
  expect(store.inventoryScan(start.partition, "one")?.rest).toBeNull();
  const scope: InventoryScope = { kind: "issues", namespace: "other" };
  expect(
    store.unfinishedInventoryScan(start.partition, scope, 12_000),
  ).toBeUndefined();
  const day = 24 * 3_600_000;
  expect(unfinished(store, start.nowMs + day - 1)).toBeDefined();
  expect(unfinished(store, start.nowMs + day)).toBeUndefined();
  // A page without the place of the next one, as an older Hub keeps it.
  const two = { ...page(1, ["a"]), scanBoundaryId: "two" };
  expect(store.recordInventoryPage(two)).toEqual(accepted);
  expect(unfinished(store)).toBeUndefined();
});
