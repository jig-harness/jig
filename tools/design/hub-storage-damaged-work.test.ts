// Scope: damaged records of work items, on each engine. An item with a record
// that can't be read stays in `work.list` and on the Work page and says so,
// every other item is as it was, and nothing that such a read left out stays.
import { expect, test } from "bun:test";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import type {
  HubRecoveryOptions,
  RecoveredHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import {
  access,
  BROKEN,
  change,
  damage,
  type Damage,
  escalate,
  everyone,
  HIDDEN,
  idOf,
  ids,
  launch,
  marked,
  NOW,
  offer,
  opening,
  others,
  presence,
  proposal,
  pullOf,
  reads,
  report,
  type Rows,
  seed,
  seedAll,
  seedForge,
  seedMerged,
  seedOffers,
  seedPull,
  seedTracked,
  SEEN,
  takeover,
  UNREADABLE,
} from "./hub-damaged-work-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

type ReadViewer = RecoveredHubStorage["readViewer"];
type Found = Parameters<NonNullable<HubRecoveryOptions["onUnreadableWork"]>>[0];

/** Every read that shows items together. */
const together = async (hub: RecoveredHubStorage, readViewer?: ReadViewer) => {
  const { list, page } = reads(hub, readViewer);
  return {
    byPriority: (await list(everyone)).items,
    byUpdate: (
      await list({ sort: [{ field: "updatedAtMs", direction: "asc" }] })
    ).items,
    active: (await list({ filter: { group: "active" } })).items,
    pulls: (await list({ filter: { group: "pulls" } })).items,
    page: (await page()).items,
    activePage: (await page(true)).items,
  };
};

/** The page has running work first. It can't tell whether a damaged item runs,
 * so there it stands behind it. A list keeps every place. */
const places = (read: string, rows: Rows) =>
  read.endsWith("age") ? ids(rows).sort() : ids(rows);

/** Whose records can be read, which attempt the log names, and whose item. */
const KINDS: readonly (readonly [string, Damage, boolean, string?])[] = [
  ["the launch evidence of its newest attempt", launch("evidence", 2), true],
  ["the launch of its newest attempt", launch("target_body", 2), true],
  ["a usage report of its newest attempt", report, true],
  ["its own row", presence, true],
  ["its own row, that says what none can say", presence, true, '"marked"'],
  ["what its newest attempt proposed", proposal(2), true],
  ["the launch evidence of an earlier attempt", launch("evidence", 1), false],
  ["the launch of an earlier attempt", launch("target_body", 1), false],
  ["an offer that an attempt took", offer, false],
];

for (const [name, kind, isMarked, text] of KINDS)
  test(`damage in ${name} takes no other item away`, async () => {
    using f = recoveryFixture();
    seedAll(f);
    const told: Found[] = [];
    using hub = await open(f, {
      now: () => NOW,
      onUnreadableWork: (found) => told.push(found),
    });
    const before = await together(hub);
    expect(ids(before.active)).toContain(idOf(5));
    expect(ids(before.activePage)).toContain(idOf(5));
    const healthy = damage(f, idOf(5), kind, text);
    const found = await together(hub);
    for (const [read, was] of Object.entries(before)) {
      const is = found[read as keyof typeof found];
      expect([read, places(read, is)]).toEqual([read, places(read, was)]);
      expect(others(is, idOf(5))).toEqual(others(was, idOf(5)));
      expect(marked(is)).toEqual(
        isMarked && ids(was).includes(idOf(5)) ? [idOf(5)] : [],
      );
      expect(JSON.stringify(is)).not.toContain("marked");
    }
    if (isMarked) {
      const rowIn = (rows: Rows) =>
        rows.find(({ workId }) => workId === idOf(5)) as Rows[number];
      const { workId, repoId, title, issueKey, priority, url, updatedAtMs } =
        rowIn(before.page);
      // The plain facts of its source, and nothing of a run.
      expect(rowIn(found.page)).toEqual({
        ...{ workId, repoId, title, issueKey, priority, url, updatedAtMs },
        state: "checking",
        checking: true,
        evidenceRevision: 5,
        reason: expect.stringContaining(UNREADABLE),
      } as Rows[number]);
    }
    expect(told).toEqual(isMarked ? [{ workId: idOf(5), attempt: 2 }] : []);
    // Put right, it is read as before, by the very next read.
    damage(f, idOf(5), kind, healthy);
    expect(await together(hub)).toEqual(before);
  });

test("a read past damage answers the same as a strict one where nothing is damaged", async () => {
  using f = recoveryFixture();
  seedAll(f);
  const told: Found[] = [];
  using hub = await open(f, {
    now: () => NOW,
    onUnreadableWork: (found) => told.push(found),
  });
  const past: ReadViewer = (at, run, signal, givesWay) =>
    hub.readViewer(at, run, signal, givesWay, true);
  expect(await together(hub, past)).toEqual(await together(hub));
  expect(told).toEqual([]);
});

test("the run that opened a pull request is damaged in its own item only", async () => {
  using f = recoveryFixture();
  seedAll(f);
  f.db.exec("UPDATE effect SET attempt_no=1 WHERE reservation='open-72'");
  using hub = await open(f, { now: () => NOW });
  const before = await together(hub);
  damage(f, idOf(2), launch("evidence", 1));
  const found = await together(hub);
  for (const [read, was] of Object.entries(before)) {
    const is = found[read as keyof typeof found];
    expect([read, places(read, is)]).toEqual([read, places(read, was)]);
    expect(others(is, idOf(2))).toEqual(others(was, idOf(2)));
    // SQLite asks nothing of that run where no list shows it.
    if (marked(is).length) expect(marked(is)).toEqual([idOf(2)]);
  }
});

test("a waiting dispatch that can't be read shows its item, and as damaged", async () => {
  using f = recoveryFixture();
  seed(f, [1, 2]);
  f.db
    .query("UPDATE attempt SET terminal='completed' WHERE work_id=?")
    .run(idOf(1));
  // Its first offer was declined, so a second one waits for a runner.
  f.db
    .query("UPDATE offer SET status='declined',evaluation=2 WHERE work_id=?")
    .run(idOf(1));
  f.db.query("UPDATE work_order SET evaluation=2 WHERE work_id=?").run(idOf(1));
  using hub = await open(f, { now: () => NOW });
  const active = async () => (await together(hub)).activePage;
  const before = await active();
  expect(ids(before)).toContain(idOf(1));
  damage(f, idOf(1), offer);
  const found = await active();
  expect(ids(found)).toEqual(ids(before));
  expect(marked(found)).toEqual([idOf(1)]);
  expect(others(found, idOf(1))).toEqual(others(before, idOf(1)));
});

for (const [name, kind, id] of [
  ["the write that opened its pull request", opening("target_body"), idOf(2)],
  ["the proof of that write", opening("evidence"), idOf(2)],
  ["a change of its source", change, idOf(4)],
] as const)
  test(`damage in ${name} still ends the read, and nothing is left out unsaid`, async () => {
    using f = recoveryFixture();
    seedAll(f);
    damage(f, id, kind);
    const told: Found[] = [];
    using hub = await open(f, {
      now: () => NOW,
      onUnreadableWork: (found) => told.push(found),
    });
    const { list, page } = reads(hub);
    for (const read of [() => list(everyone), page, () => page(true)])
      await expect(read()).rejects.toMatchObject({ code: "storage-error" });
    expect(told).toEqual([]);
  });

test("a damaged handover marks its pull request, and the active page stands", async () => {
  using f = recoveryFixture();
  seedAll(f);
  using hub = await open(f, { now: () => NOW });
  seedForge(f);
  const before = await together(hub);
  const healthy = damage(f, pullOf(73), takeover);
  const found = await together(hub);
  for (const [read, was] of Object.entries(before)) {
    const is = found[read as keyof typeof found];
    // The issue that it was handed over for may stand beside it.
    const unlinked = [pullOf(73), idOf(3)];
    expect([read, others(is, ...unlinked)]).toEqual([
      read,
      others(was, ...unlinked),
    ]);
    expect(ids(is)).toEqual(
      expect.arrayContaining(ids(was).filter((id) => unlinked.includes(id))),
    );
    // The record names both of them.
    expect([read, marked(is)]).toEqual([
      read,
      unlinked.sort().filter((id) => ids(is).includes(id)),
    ]);
  }
  damage(f, pullOf(73), takeover, healthy);
  expect(await together(hub)).toEqual(before);
});

test("damage in a record that many items share ends the read and marks none of them", async () => {
  using f = recoveryFixture();
  seedAll(f);
  const partition = `repo:["github.com","${SEEN.repositoryId}"]`;
  // Every approved pull request asks where its base branch moved.
  f.db
    .query(
      `UPDATE source_item SET forge_decision='approved',approval_base_ref='main',approval_rev=1,
        approval_observed_ms=?,family_revision=? WHERE p=?`,
    )
    .run(
      NOW - 1,
      JSON.stringify({
        approvalEvidence: {
          revision: 1,
          trust: "trusted",
          coverage: "complete",
          observedAtMs: NOW - 1,
        },
      }),
      partition,
    );
  f.db
    .query(
      "INSERT INTO event_record VALUES ('work','publisher-base-move',?,1,'b',1,?)",
    )
    .run(partition, '{"version":1,"ref":"main"}');
  const told: Found[] = [];
  using hub = await open(f, {
    now: () => NOW,
    onUnreadableWork: (found) => told.push(found),
  });
  const { list, page } = reads(hub);
  expect((await list(everyone)).items).toHaveLength(10);
  f.db
    .query("UPDATE event_record SET body=? WHERE family='publisher-base-move'")
    .run(BROKEN);
  for (const read of [() => list(everyone), page, () => page(true)])
    await expect(read()).rejects.toMatchObject({ code: "storage-error" });
  expect(told).toEqual([]);
});

test("a page with damaged items first, last and side by side neither skips nor repeats one", async () => {
  using f = recoveryFixture();
  const numbers = Array.from({ length: 11 }, (_, n) => n + 1);
  seed(f, numbers);
  using hub = await open(f, { now: () => NOW });
  const { list } = reads(hub);
  for (const sort of [
    undefined,
    [{ field: "priority", direction: "asc" }],
    [{ field: "updatedAtMs", direction: "asc" }],
  ] as const) {
    const walk = async () => {
      const seen: string[] = [];
      let pageCursor: string | undefined;
      do {
        const { items, page } = await list({
          limit: 3,
          ...(sort ? { sort: [...sort] } : {}),
          ...(pageCursor ? { pageCursor } : {}),
        });
        expect(page.totalEstimate).toBe(11);
        seen.push(...items.map(({ workId }) => workId));
        pageCursor = page.nextCursor ?? undefined;
      } while (pageCursor);
      return seen;
    };
    const order = await walk();
    expect(new Set(order).size).toBe(11);
    // The first of a page, the last of one, and two beside each other.
    const hurt = [0, 2, 5, 6].map((n) => String(order[n]));
    for (const id of hurt) damage(f, id, launch("evidence", 2));
    const row = String(order[8]);
    damage(f, row, presence);
    expect(await walk()).toEqual(order);
    for (const id of hurt)
      damage(f, id, launch("evidence", 2), '{"startedAtMs":1}');
    damage(f, row, presence, "{}");
  }
});

test("damage in a repository tells nothing to somebody who may not read it", async () => {
  using f = recoveryFixture();
  seed(f, [1, 2]);
  seed(f, [3, 4], HIDDEN);
  const told: Found[] = [];
  using hub = await open(f, {
    now: () => NOW,
    onUnreadableWork: (found) => told.push(found),
  });
  let count = 0;
  const counted: ReadViewer = (...asked) => {
    count++;
    return hub.readViewer(...asked);
  };
  const { list, page } = reads(hub, counted);
  const seen = async () => {
    count = 0;
    const whole = await list(everyone);
    const plain = await page();
    const active = await page(true);
    return { whole, plain, active, count };
  };
  const before = await seen();
  for (const kind of [
    launch("evidence", 2),
    launch("target_body", 2),
    report,
    presence,
    proposal(2),
    offer,
  ])
    damage(f, idOf(3, HIDDEN), kind);
  // The same rows, numbers and places, and not even one read more.
  expect(await seen()).toEqual(before);
  expect(told).toEqual([]);
  const both = {
    ...access,
    repositories: [SEEN.repoId, HIDDEN.repoId],
  } as ViewerAccess;
  const { items } = await list(everyone, both);
  expect(items).toHaveLength(4);
  expect(marked(items)).toEqual([idOf(3, HIDDEN)]);
  expect(told).toEqual([{ workId: idOf(3, HIDDEN), attempt: 2 }]);
});

const reader = {
  ...access,
  capabilities: ["work.read", "health.read"],
  fleetScope: "all",
  visibleHostIds: ["d".repeat(32)],
} as ViewerAccess;

for (const repository of [SEEN, HIDDEN]) {
  const where =
    repository === SEEN ? "" : " in a repository that nobody here may read";
  const isOwn = repository === SEEN;

  test(`Health stands beside a launch with an unknown outcome that can't be read${where}`, async () => {
    using f = recoveryFixture();
    seed(f, [8, 9]);
    seed(f, [1], repository);
    const id = idOf(1, repository);
    escalate(f, id);
    using hub = await open(f, { now: () => NOW });
    // The launch began before the end of the last quarantine.
    f.db.exec(`UPDATE instance_root SET quarantine_until=${NOW - 1}`);
    const { page } = reads(hub);
    const look = async () => {
      const found = [await page(false, reader), await page(true, reader)];
      return found.map(({ items, health }) => ({
        items,
        active: health.quarantineActive,
      }));
    };
    const before = await look();
    expect(before.map(({ active }) => active)).toEqual([false, false]);
    damage(f, id, launch("evidence", 2));
    const after = await look();
    for (const [n, { items, active }] of after.entries()) {
      expect(active).toBe(true);
      expect(marked(items)).toEqual(isOwn ? [id] : []);
      expect(others(items, id)).toEqual(others(before[n]?.items ?? [], id));
    }
  });

  test(`an offer that led to a pull request ends no page when it can't be read${where}`, async () => {
    using f = recoveryFixture();
    seedAll(f);
    seed(f, [8, 9], repository);
    const opener = idOf(8, repository);
    const merged = seedMerged(f, 92, opener, repository);
    const tracked = seedTracked(f, 91, repository);
    seedOffers(f);
    using hub = await open(f, { now: () => NOW });
    seedForge(f, repository);
    const look = async () => {
      const rows = await together(hub);
      const { page } = reads(hub);
      const { items } = await page(true, reader);
      const { queue, ...found } = {
        ...rows,
        queue: (await reads(hub).list({ filter: { group: "queue" } })).items,
      };
      return { ...found, queue, withHealth: items };
    };
    const before = await look();
    for (const id of [opener, merged, tracked]) {
      // The row of an issue also tells of the follow-up of its merge.
      const hurt = id === merged ? [opener, merged] : [id];
      const healthy = damage(f, id, offer);
      const after = await look();
      for (const [name, rows] of Object.entries(after)) {
        const was = before[name as keyof typeof before];
        expect([id, name, others(rows, ...hurt)]).toEqual([
          id,
          name,
          others(was, ...hurt),
        ]);
        const shown = hurt.filter((one) => ids(rows).includes(one)).sort();
        expect([id, name, marked(rows)]).toEqual([id, name, shown]);
        for (const one of hurt)
          if (ids(was).includes(one)) expect([name, ...shown]).toContain(one);
      }
      // Nobody can tell whether the work is done, so the active page shows it.
      expect([id, ids(after.activePage).includes(id)]).toEqual([id, isOwn]);
      damage(f, id, offer, healthy);
      expect(await look()).toEqual(before);
    }
  });
}

test("what reads a single item, to show it or to act on it, still refuses a damaged one", async () => {
  using f = recoveryFixture();
  seed(f, [1, 2]);
  seedPull(f, 71, idOf(1));
  using hub = await open(f, { now: () => NOW });
  const { "work.show": show } = createRecoveredWorkProjection({
    storage: hub,
    repositories: [SEEN],
    now: () => NOW,
  });
  const shown = () => show({ workId: pullOf(71) }, { access } as never);
  expect(shown()).toMatchObject({ ok: true });
  damage(f, idOf(1), presence);
  damage(f, idOf(2), launch("evidence", 2));
  expect(marked((await reads(hub).list(everyone)).items)).toEqual([
    idOf(1),
    idOf(2),
  ]);
  expect(shown).toThrow();
  for (const n of [1, 2])
    expect(() => hub.workItem(idOf(n), [SEEN.repositoryId])).toThrow();
});

test("a failure of the store beside a damaged record still ends the read", async () => {
  using f = recoveryFixture();
  seedAll(f);
  damage(f, idOf(5), launch("evidence", 2));
  const told: Found[] = [];
  using hub = await open(f, {
    now: () => NOW,
    onUnreadableWork: (found) => told.push(found),
  });
  const { list } = reads(hub);
  expect(marked((await list(everyone)).items)).toEqual([idOf(5)]);
  told.length = 0;
  // Only the load of a single item reads this table.
  f.db.exec("ALTER TABLE merge_wish RENAME TO merge_wish_away");
  await expect(list(everyone)).rejects.toMatchObject({ code: "storage-error" });
  f.db.exec("ALTER TABLE merge_wish_away RENAME TO merge_wish");
  // A reader that has a fault of its own, or no time left.
  const failing =
    (failure: Error): ReadViewer =>
    (at, run, ...more) =>
      hub.readViewer(
        at,
        (view, turn) =>
          run(
            {
              ...view,
              linkedItems: () => {
                throw failure;
              },
            },
            turn,
          ),
        ...more,
      );
  await expect(
    reads(hub, failing(new TypeError("a mistake"))).list(everyone),
  ).rejects.toThrow("a mistake");
  const late = new DOMException("The time is over", "TimeoutError");
  await expect(
    reads(hub, undefined, AbortSignal.abort(late)).list(everyone),
  ).rejects.toBe(late);
  expect(told).toEqual([]);
  expect(marked((await list(everyone)).items)).toEqual([idOf(5)]);
});
