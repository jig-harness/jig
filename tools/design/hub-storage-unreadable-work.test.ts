// Scope: damaged records of work items, on each engine. An item with a record
// that no longer parses stays in `work.list` and on the Work page as one that
// can't be read, every other item is as it was, and a failure of the store
// itself still ends the read.
import { Database, type SQLiteError } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createBoundedLogger } from "../../packages/hub/src/core/logger.ts";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { createRecoveredFeed } from "../../packages/hub/src/adapters/viewer/recovered-feed.ts";
import { createRecoveredWorkList } from "../../packages/hub/src/adapters/viewer/recovered-work-list.ts";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import { createRecoveredViewerWorkStore } from "../../packages/hub/src/adapters/viewer/recovered-work-store.ts";
import {
  succeed,
  type ViewerAccess,
} from "../../packages/hub/src/core/viewer/ports.ts";
import { createWorkRequests } from "../../packages/hub/src/core/viewer/work-requests.ts";
import {
  RECOVERY_LOG_EVENTS,
  unreadableWork,
} from "../../packages/hub/src/program/recovery.ts";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { openedByWork } from "../../packages/hub/src/storage/publication.ts";
import { scanWork } from "../../packages/hub/src/storage/viewer-read.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const NOW = 1_900_000_000_000;
const HOST = "d".repeat(32);
const SEEN = { repositoryId: "1001", repoId: "sample/widgets" };
const HIDDEN = { repositoryId: "1002", repoId: "sample/secrets" };
const BROKEN = '{"startedAtMs":17 marked-content';
const UNREADABLE = "Jig can't read a stored record of this item.";

const access = {
  instanceId: "sample",
  principalId: "viewer",
  principalKind: "human",
  audience: "browser",
  scopeDigest: "a".repeat(64),
  grantRevision: 1,
  grantExpiresAtMs: Number.MAX_SAFE_INTEGER,
  repositories: [SEEN.repoId],
  capabilities: ["work.read"],
  fleetScope: "none",
  visibleHostIds: [],
  teamIds: [],
} as unknown as ViewerAccess;

const idOf = (n: number, { repositoryId } = SEEN) =>
  `issue:github.com:${repositoryId}:${n}`;
const pullOf = (n: number) => `pull:github.com:${SEEN.repositoryId}:${n}`;

type Fixture = ReturnType<typeof recoveryFixture>;

/** Issues whose two attempts each have a launch and a usage report. */
function seed({ db }: Fixture, numbers: readonly number[], repository = SEEN) {
  for (const n of numbers) {
    const id = idOf(n, repository);
    db.query(
      `INSERT INTO source_item(p,item,source_kind,source_state,repo,issue_key,family_revision,evidence_rev,title,presence,priority)
        VALUES ('tracker:github.com',?,'issue','open',?,?,'{}',?,?,'{}',?)`,
    ).run(
      `["${repository.repositoryId}","${n}"]`,
      repository.repositoryId,
      String(n),
      n,
      `Item ${n}`,
      n % 3,
    );
    db.query("INSERT INTO work_order VALUES ('work',?,?,1,1,NULL,1,'{}')").run(
      id,
      id,
    );
    for (const no of [1, 2]) {
      db.query(
        "INSERT INTO offer VALUES ('work',?,?,'boot',?,1,1,'claimed',?,'{}')",
      ).run(`offer-${id}-${no}`, HOST, id, NOW - 1);
      db.query(
        "INSERT INTO attempt VALUES ('work',?,?,?,'boot',1,?,?,NULL,NULL,'failed',?)",
      ).run(id, no, HOST, `lease-${id}-${no}`, NOW - 1, NOW - 9_000 + n + no);
      db.query(
        "INSERT INTO effect VALUES ('work',?,?,?,?,'launch','{\"model\":\"m\"}','digest',1,'settled',?,?)",
      ).run(
        `launch-${id}-${no}`,
        id,
        no,
        `${repository.repositoryId}${n}${no}`.padStart(32, "0"),
        JSON.stringify({ startedAtMs: NOW - 8_000 }),
        NOW - 8_500,
      );
      db.query(
        `INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,work_id,attempt_no,host_id,details)
          VALUES ('work','host',?,1,?,?,'complete',?,?,?,'{"usage":{}}')`,
      ).run(`["result","${id}",${no}]`, id, NOW - 7_000, id, no, HOST);
    }
  }
}

function seedPull({ db }: Fixture, n: number, opener?: string) {
  db.query(
    `INSERT INTO source_item(p,item,source_kind,source_state,repo,pr_number,family_revision,evidence_rev,title,presence)
      VALUES (?,?,'pull','open',?,?,'{}',1,?,'{}')`,
  ).run(
    `repo:["github.com","${SEEN.repositoryId}"]`,
    `["pull",${n}]`,
    SEEN.repositoryId,
    n,
    `Pull ${n}`,
  );
  if (!opener) return;
  db.query(
    "INSERT INTO effect VALUES ('work',?,?,2,?,'forge.write',?,'digest',1,'confirmed-applied',?,?)",
  ).run(
    `open-${n}`,
    opener,
    `9${n}`.padStart(32, "0"),
    JSON.stringify({
      action: "pr-open",
      repo: SEEN.repoId,
      branch: `jig/${n}`,
    }),
    JSON.stringify({ appliedProof: { forgeRecordId: String(n) } }),
    NOW - 6_000,
  );
}

const launch = (column: string, no: number) => (id: string) =>
  [
    `UPDATE effect SET ${column}=? WHERE work_id=? AND attempt_no=${no} AND effect_kind='launch'`,
    id,
  ] as const;
const report = (id: string) =>
  [
    "UPDATE observation SET details=? WHERE work_id=? AND attempt_no=2 AND source='host'",
    id,
  ] as const;
const opening = (column: string) => (id: string) =>
  [
    `UPDATE effect SET ${column}=? WHERE work_id=? AND effect_kind='forge.write'`,
    id,
  ] as const;
const order = (id: string) =>
  ["UPDATE work_order SET eligibility=? WHERE work_id=?", id] as const;
const hold = (id: string) =>
  ["UPDATE control_request SET arguments=? WHERE target=?", id] as const;
const change = (id: string) =>
  [
    "UPDATE event_record SET body=? WHERE family='trusted-confirmation' AND entity=? AND revision=1",
    JSON.stringify(id.split(":").slice(2)),
  ] as const;
const takeover = (id: string) =>
  [
    "UPDATE event_record SET body=? WHERE family='pull-takeover' AND entity=?",
    `["pull",${id.split(":").at(-1)}]`,
  ] as const;
const presence = (id: string) =>
  [
    "UPDATE source_item SET presence=? WHERE p='tracker:github.com' AND item=?",
    JSON.stringify(id.split(":").slice(2)),
  ] as const;

type Damage = (id: string) => readonly [string, string];

function damage({ db }: Fixture, id: string, kind: Damage, text = BROKEN) {
  const [update, key] = kind(id);
  expect(db.query(update).run(text, key).changes).toBe(1);
}

function reads(hub: RecoveredHubStorage) {
  const options = {
    storage: hub,
    repositories: [SEEN, HIDDEN],
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 0,
    now: () => NOW,
  };
  const list = createRecoveredWorkList(options);
  const feed = createRecoveredFeed(options);
  const { signal } = new AbortController();
  return {
    async list(query: Parameters<typeof list>[0] = {}, reader = access) {
      const found = await list.inSlices(query, reader, hub.readViewer, signal);
      if (!found.ok || !found.value.page.ok)
        throw new Error("the list was refused");
      return found.value.page.value;
    },
    async page(activeWork = false, reader = access) {
      const found = await feed.snapshotInSlices(
        { views: ["work", "merge", "inbox"] },
        reader,
        false,
        signal,
        async () => reader,
        activeWork,
      );
      if (!found.ok) throw new Error(`the page was refused: ${found.code}`);
      const { rows: items, inbox } = found.value;
      return { items, inbox };
    },
  };
}

const everyone: Parameters<ReturnType<typeof reads>["list"]>[0] = {
  sort: [{ field: "priority", direction: "asc" }],
};

/** Six issues that run, with holds, changes of the source and pull requests:
 * 71 and 72 were opened by issues 1 and 2, and 73 was handed over for 3. The
 * seventh waits at the first place of the queue. */
function seedAll(f: Fixture) {
  const numbers = [1, 2, 3, 4, 5, 6];
  seed(f, [...numbers, 7]);
  f.db
    .query(
      "UPDATE attempt SET terminal=NULL,expires_ms=? WHERE attempt_no=2 AND work_id<>?",
    )
    .run(NOW + 60_000, idOf(7));
  f.db
    .query(
      "UPDATE work_order SET eligibility='{\"pickupPosition\":1}' WHERE work_id=?",
    )
    .run(idOf(7));
  seedPull(f, 71, idOf(1));
  seedPull(f, 72, idOf(2));
  seedPull(f, 73);
  for (const n of numbers)
    f.db
      .query(
        "INSERT INTO event_record VALUES ('tracker:github.com','trusted-confirmation',?,1,'b',?,?)",
      )
      .run(
        `["${SEEN.repositoryId}","${n}"]`,
        NOW - 1_000 + n,
        JSON.stringify({ sourceUpdatedAtMs: NOW - 1_000 + n }),
      );
  for (const n of [2, 4])
    f.db
      .query(
        "INSERT INTO control_request VALUES ('work',?,?,'hold','person',1,'{\"args\":{}}',NULL)",
      )
      .run(`hold-${n}`, idOf(n));
  f.db
    .query(
      "INSERT INTO event_record VALUES (?,'pull-takeover','[\"pull\",73]',1,?,?,?)",
    )
    .run(
      `repo:["github.com","${SEEN.repositoryId}"]`,
      idOf(3),
      NOW - 5_000,
      JSON.stringify({
        version: 1,
        repo: SEEN.repoId,
        branch: "person/73",
        baseBranch: "main",
        issue: idOf(3),
        actor: "person",
      }),
    );
}

/** Every read that shows items together. */
const together = async (hub: RecoveredHubStorage) => {
  const { list, page } = reads(hub);
  return {
    list: (await list(everyone)).items,
    byUpdate: (
      await list({ sort: [{ field: "updatedAtMs", direction: "asc" }] })
    ).items,
    queue: (await list({ filter: { group: "queue" } })).items,
    group: (await list({ filter: { group: "active" } })).items,
    page: (await page()).items,
    activePage: (await page(true)).items,
  };
};

/** What these reads show without damage, read once for all cases. */
const undamaged = (() => {
  let shown: ReturnType<typeof together> | undefined;
  const read = async () => {
    using f = recoveryFixture();
    seedAll(f);
    using hub = await open(f, { now: () => NOW });
    return await together(hub);
  };
  return () => (shown ??= read());
})();

for (const [name, kind, id, text = BROKEN] of [
  ["the write that opened its pull request", opening("target_body"), idOf(2)],
  ["the proof of that write", opening("evidence"), idOf(2)],
  ["the record that it was handed over", takeover, pullOf(73)],
  ["its order", order, idOf(4)],
  ["a hold on it", hold, idOf(4)],
  ["a change of its source", change, idOf(4)],
  ["the time of that change", change, idOf(4), '{"sourceUpdatedAtMs":"x"}'],
  ["that time, below zero", change, idOf(4), '{"sourceUpdatedAtMs":-7}'],
] as const)
  test(`no list ends or changes another item for damage in ${name}`, async () => {
    using f = recoveryFixture();
    seedAll(f);
    damage(f, id, kind, text);
    using hub = await open(f, { now: () => NOW });
    const found = await together(hub);
    // Nobody can read from a damaged write which pull request it opened.
    const opened = id === idOf(2) ? [pullOf(72)] : [];
    const behind = { [idOf(2)]: idOf(2), [pullOf(73)]: idOf(3) }[id];
    for (const [read, was] of Object.entries(await undamaged())) {
      const is = found[read as keyof typeof found];
      const ids = (rows: typeof is) => rows.map(({ workId }) => workId).sort();
      // The group shows an issue that its pull request stood for until now.
      const shown = read === "group" && behind ? [behind] : [];
      expect([read, ids(is)]).toEqual([read, [...ids(was), ...shown].sort()]);
      expect(is.filter(({ reason }) => reason?.includes(UNREADABLE))).toEqual(
        is.filter(({ workId }) => workId === id),
      );
      const others = (rows: typeof is) =>
        rows.filter(
          ({ workId }) => ![id, ...opened, ...shown].includes(workId),
        );
      expect(others(is)).toEqual(others(was));
    }
    expect(found.group.map(({ workId }) => workId)).toContain(idOf(4));
    expect(found.queue.map(({ workId }) => workId)).toEqual([idOf(7)]);
    // A command reads the record strictly, and none is recorded.
    expect(() => hub.workItem(id, [SEEN.repositoryId])).toThrow();
  });

test("a damaged write of an earlier attempt is told of and not lost", async () => {
  using f = recoveryFixture();
  seedAll(f);
  f.db.exec("UPDATE effect SET attempt_no=1 WHERE reservation='open-72'");
  damage(f, idOf(2), opening("evidence"));
  using hub = await open(f, { now: () => NOW });
  for (const rows of Object.values(await together(hub)))
    for (const { workId, reason } of rows)
      expect([workId, reason?.includes(UNREADABLE) ?? false]).toEqual([
        workId,
        workId === idOf(2),
      ]);
});

test("damage in the parts of the change times costs no neighbour, no place and no turn", async () => {
  // About 500 records make a part: items 1 to 12 have 200 each, so two share
  // one, and item 13 has 1,300, so it takes three. A page takes 4 at a time.
  const numbers = Array.from({ length: 13 }, (_, n) => n + 1);
  const read = async (damaged: readonly (readonly [number, number])[]) => {
    using f = recoveryFixture();
    seed(f, numbers);
    for (const n of numbers)
      f.db
        .query(
          `WITH RECURSIVE reads(r) AS (SELECT 1 UNION ALL SELECT r+1 FROM reads WHERE r<?)
          INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
          SELECT 'tracker:github.com','trusted-confirmation',?,r,'b',?+r,'{}' FROM reads`,
        )
        .run(
          n === 13 ? 1_300 : 200,
          `["${SEEN.repositoryId}","${n}"]`,
          NOW - 1_000_000 + n * 2_000,
        );
    for (const [n, revision] of damaged)
      expect(
        f.db
          .query(
            "UPDATE event_record SET body=? WHERE family='trusted-confirmation' AND entity=? AND revision=?",
          )
          .run(BROKEN, `["${SEEN.repositoryId}","${n}"]`, revision).changes,
      ).toBe(1);
    using hub = await open(f, { now: () => NOW });
    return await hub.readViewer(NOW, async (view, turn) => {
      let turns = 0;
      const shown: { workId: string; bad: boolean; changedAtMs: number }[] = [];
      const parts: number[] = [];
      await scanWork(
        view,
        async (force) => {
          turns++;
          await turn(force);
        },
        [
          [SEEN.repositoryId],
          100,
          undefined,
          undefined,
          { linkedRepositories: [SEEN.repositoryId] },
        ],
        (items) => {
          parts.push(items.length);
          for (const { workId, unreadable, changedAtMs } of items)
            shown.push({ workId, bad: unreadable === true, changedAtMs });
        },
      );
      return { turns, shown, parts };
    });
  };
  const healthy = await read([]);
  expect(healthy.shown).toHaveLength(13);
  expect(healthy.parts).toEqual([4, 4, 4, 1]);
  for (const damaged of [
    [[6, 100]],
    // Both of one part, the first and the last of others, and the long one.
    [
      [1, 1],
      [4, 200],
      [5, 77],
      [6, 100],
      [12, 200],
      [13, 700],
    ],
    numbers.map((n) => [n, 3]),
  ] as const) {
    const found = await read(damaged as readonly (readonly [number, number])[]);
    const bad = damaged.map(([n]) => idOf(n));
    // The same rows at the same places with the same times.
    expect(found.shown).toEqual(
      healthy.shown.map((row) => ({ ...row, bad: bad.includes(row.workId) })),
    );
    expect(found.parts).toEqual(healthy.parts);
    expect(found.turns).toBeGreaterThan(healthy.turns);
  }
});

test("an item whose change time is repaired can be read at the next list", async () => {
  using f = recoveryFixture();
  seedAll(f);
  damage(f, idOf(4), change);
  using hub = await open(f, { now: () => NOW });
  const unreadable = async () =>
    (await reads(hub).list(everyone)).items
      .filter(({ reason }) => reason?.includes(UNREADABLE))
      .map(({ workId }) => workId);
  expect(await unreadable()).toEqual([idOf(4)]);
  expect(await unreadable()).toEqual([idOf(4)]);
  // The repair leaves the number of records and the newest one as they were.
  damage(f, idOf(4), change, JSON.stringify({ sourceUpdatedAtMs: NOW - 996 }));
  expect(await unreadable()).toEqual([]);
});

test("damage in a record that many items share ends the read and marks none of them", async () => {
  using f = recoveryFixture();
  seedAll(f);
  // The moves of a repository's base branches belong to no single item. Every
  // approved pull request asks for them.
  const partition = `repo:["github.com","${SEEN.repositoryId}"]`;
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
  const told: unknown[] = [];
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

test("only a read that is shown passes over a damaged write", () => {
  using f = recoveryFixture();
  seedAll(f);
  damage(f, idOf(2), opening("evidence"));
  const db = drizzle(f.db);
  const plain: Queries = {
    all: (query) => db.all(query),
    run: (query) => db.run(query),
  };
  const numbers = (read: Queries) =>
    openedByWork(read, [idOf(1), idOf(2)]).map(({ pullId }) => pullId);
  expect(() => numbers(plain)).toThrow();
  // A decision may be pinned to one position too. It must not take the damaged
  // write for none.
  expect(() => numbers({ ...plain, pinned: new Map() })).toThrow();
  expect(
    numbers({ ...plain, pinned: new Map(), resume: () => undefined }),
  ).toEqual([pullOf(71)]);
});

for (const [name, kind, unreadable] of [
  ["the launch evidence of its newest attempt", launch("evidence", 2), true],
  ["the launch of its newest attempt", launch("target_body", 2), true],
  ["a usage report of its newest attempt", report, true],
  ["its own row", presence, true],
  ["the launch evidence of an earlier attempt", launch("evidence", 1), false],
  [
    "its offers",
    ((id) => [
      "UPDATE offer SET payload=? WHERE work_id=? AND offer_id LIKE '%-2'",
      id,
    ]) satisfies Damage,
    false,
  ],
] as const)
  test(`an item with damage in ${name} takes no other item away`, async () => {
    using f = recoveryFixture();
    seed(f, [1, 2, 3, 4, 5, 6]);
    using hub = await open(f, { now: () => NOW });
    const { list, page } = reads(hub);
    const before = await list(everyone);
    const pageBefore = await page();
    expect(before.items).toHaveLength(6);
    damage(f, idOf(3), kind);

    const views = [
      [before.items, (await list(everyone)).items],
      [pageBefore.items, (await page()).items],
    ] as const;
    for (const [was, is] of views) {
      expect(is.map(({ workId }) => workId)).toEqual(
        was.map(({ workId }) => workId),
      );
      const others = (rows: typeof is) =>
        rows.filter(({ workId }) => workId !== idOf(3));
      expect(others(is)).toEqual(others(was));
      const damaged = is.find(({ workId }) => workId === idOf(3));
      if (unreadable)
        expect(damaged).toMatchObject({
          title: "Item 3",
          state: "checking",
          checking: true,
          reason: expect.stringContaining(UNREADABLE),
        });
      else expect(damaged?.reason).not.toContain(UNREADABLE);
      expect(JSON.stringify(is)).not.toContain("marked-content");
    }
  });

for (const [name, kind] of [
  ["launch evidence", launch("evidence", 2)],
  ["a launch", launch("target_body", 2)],
  ["a usage report", report],
  ["its own row", presence],
] as const)
  test(`the Work page of the active work keeps an item with damage in ${name}`, async () => {
    using f = recoveryFixture();
    seed(f, [1, 2, 3]);
    f.db.exec("UPDATE attempt SET terminal=NULL WHERE attempt_no=2");
    f.db.query("UPDATE attempt SET expires_ms=?").run(NOW + 60_000);
    using hub = await open(f, { now: () => NOW });
    const { page } = reads(hub);
    const before = (await page(true)).items;
    expect(before).toHaveLength(3);
    damage(f, idOf(2), kind);
    const { items } = await page(true);
    expect(items.map(({ workId }) => workId).sort()).toEqual(
      [1, 2, 3].map((n) => idOf(n)),
    );
    expect(
      items.filter(({ reason }) => reason?.includes(UNREADABLE)),
    ).toMatchObject([{ workId: idOf(2) }]);
    const others = (rows: typeof items) =>
      rows.filter(({ workId }) => workId !== idOf(2));
    expect(others(items)).toEqual(others(before));
  });

test("a pull request whose opening attempt is damaged takes no other item away", async () => {
  using f = recoveryFixture();
  seed(f, [1, 2, 3]);
  seedPull(f, 71, idOf(1));
  seedPull(f, 72, idOf(2));
  using hub = await open(f, { now: () => NOW });
  const { list, page } = reads(hub);
  const before = (await list(everyone)).items;
  damage(f, idOf(2), launch("evidence", 2));
  const untouched = [idOf(1), idOf(3), pullOf(71)];
  const kept = (rows: typeof before) =>
    rows.filter(({ workId }) => untouched.includes(workId));
  for (const { items } of [await list(everyone), await page()]) {
    expect(items).toHaveLength(5);
    expect(items.find(({ workId }) => workId === idOf(2))?.reason).toContain(
      UNREADABLE,
    );
  }
  expect(kept((await list(everyone)).items)).toEqual(kept(before));
});

test("a record that parses and says what no record can say is damaged too", async () => {
  using f = recoveryFixture();
  seed(f, [1, 2, 3]);
  using hub = await open(f, { now: () => NOW });
  const { list, page } = reads(hub);
  damage(f, idOf(2), presence, '"marked-content"');
  for (const { items } of [await list(everyone), await page()])
    expect(
      items.map(({ reason }) => reason?.includes(UNREADABLE)).sort(),
    ).toEqual([false, false, true]);
});

test("the page of one item leaves no damaged link out", async () => {
  using f = recoveryFixture();
  seed(f, [1]);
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
  expect((await reads(hub).list(everyone)).items).toHaveLength(2);
  expect(shown).toThrow();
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
    const [first, , last, , , fifth, sixth] = order;
    for (const id of [first, last, fifth, sixth])
      damage(f, String(id), launch("evidence", 2));
    damage(f, String(order[8]), presence);
    expect(await walk()).toEqual(order);
    for (const id of [first, last, fifth, sixth])
      damage(f, String(id), launch("evidence", 2), '{"startedAtMs":1}');
    damage(f, String(order[8]), presence, "{}");
  }
});

test("damage in a repository tells nothing to somebody who may not read it", async () => {
  using f = recoveryFixture();
  seed(f, [1, 2]);
  seed(f, [3, 4], HIDDEN);
  const told: unknown[] = [];
  using hub = await open(f, {
    now: () => NOW,
    onUnreadableWork: (found) => told.push(found),
  });
  const { list, page } = reads(hub);
  const seen = async () => [
    await list(everyone),
    (await page()).items,
    (await page()).inbox,
    (await page(true)).items,
  ];
  const before = await seen();
  for (const kind of [
    launch("evidence", 2),
    launch("target_body", 2),
    report,
    presence,
  ])
    damage(f, idOf(3, HIDDEN), kind);
  expect(await seen()).toEqual(before);
  expect(told).toEqual([]);
  const both = {
    ...access,
    repositories: [SEEN.repoId, HIDDEN.repoId],
  } as ViewerAccess;
  expect((await list(everyone, both)).items).toHaveLength(4);
  expect(told).toEqual([
    { workId: idOf(3, HIDDEN), attempt: 2, readable: false },
  ]);
});

test("the log names a damaged item and its attempt once for each change", async () => {
  using f = recoveryFixture();
  seed(f, [1, 2, 3]);
  const lines: { level: string; event: string; fields?: unknown }[] = [];
  const logger = createBoundedLogger({
    clock: createSystemClock(),
    writer: { write: async (batch) => void lines.push(...batch) },
    events: RECOVERY_LOG_EVENTS,
  });
  const written = async () => {
    await logger.idle();
    return lines
      .splice(0)
      .map(({ level, event, fields }) => [level, event, fields]);
  };
  using hub = await open(f, {
    now: () => NOW,
    onUnreadableWork: unreadableWork(logger),
  });
  const { list, page } = reads(hub);
  damage(f, idOf(1), launch("evidence", 2));
  damage(f, idOf(2), presence);
  for (let read = 0; read < 3; read++) {
    await list(everyone);
    await page();
  }
  const line = (level: string, n: number, readable: boolean) => [
    level,
    "hub.work-unreadable",
    { workId: idOf(n), attempt: 2, readable },
  ];
  const told = await written();
  expect(told).toHaveLength(2);
  expect(told).toContainEqual(line("error", 1, false));
  expect(told).toContainEqual(line("error", 2, false));
  damage(f, idOf(1), launch("evidence", 2), '{"startedAtMs":1}');
  await list(everyone);
  await list(everyone);
  expect(await written()).toEqual([line("info", 1, true)]);
});

test("a failure of the store in the place of a damaged record still ends the read", async () => {
  using f = recoveryFixture();
  seed(f, [1, 2, 3]);
  using hub = await open(f, { now: () => NOW });
  const { list } = reads(hub);
  expect((await list(everyone)).items).toHaveLength(3);
  // The table that only the load of a single item reads is gone.
  f.db.exec("ALTER TABLE merge_wish RENAME TO merge_wish_away");
  f.db.exec("ALTER TABLE observation RENAME TO observation_away");
  await expect(list(everyone)).rejects.toMatchObject({ code: "storage-error" });
});

test("only a record that can't be decoded counts as damaged", async () => {
  const {
    DamagedDatabase,
    DamagedSharedRecord,
    HubStorageError,
    isUnreadableRecord,
  } = await import("../../packages/hub/src/storage/connection.ts");
  const { PostgresFailure } = await import(
    "../../packages/hub/src/storage/postgres/failure.ts"
  );
  using db = new Database(":memory:");
  /** What SQLite itself says of a statement that it can't run. */
  const refusal = (...statements: string[]) => {
    try {
      for (const statement of statements) db.query(statement).all();
    } catch (error) {
      return error as SQLiteError;
    }
    throw new Error("SQLite ran it");
  };
  const malformed = refusal("SELECT json_extract('{x','$.a')");
  const full = refusal(
    "CREATE TABLE filled(x)",
    "PRAGMA max_page_count=2",
    "INSERT INTO filled VALUES (zeroblob(100000))",
  );
  expect(full.errno).toBe(13);
  const wrapped = (cause: Error) =>
    new HubStorageError("storage-error", cause.message, { cause });
  for (const error of [
    new HubStorageError("invalid-database", "invalid stored Hub item presence"),
    malformed,
    wrapped(malformed),
    new PostgresFailure("22P02", "invalid input syntax for type json"),
    new PostgresFailure("22P05", "unsupported Unicode escape sequence"),
  ])
    expect(isUnreadableRecord(error)).toBe(true);
  for (const error of [
    new DamagedDatabase("database disk image is malformed"),
    new DamagedSharedRecord(malformed),
    wrapped(new DamagedSharedRecord(malformed)),
    refusal("SELECT * FROM effect"),
    refusal("SELECT json_extract('{}','a')"),
    full,
    wrapped(full),
    new HubStorageError("storage-error", "malformed JSON"),
    ...["lost", "deadline", "53100", "57014", "58030", "XX001", "25P02"].map(
      (code) => new PostgresFailure(code, "invalid input syntax for type json"),
    ),
    new TypeError("a mistake in the program"),
  ])
    expect(isUnreadableRecord(error)).toBe(false);
});

test("a command that acts on a damaged item is refused as before and records nothing", async () => {
  using f = recoveryFixture();
  seed(f, [1, 2, 3, 4]);
  seedPull(f, 71, idOf(1));
  seedPull(f, 72, idOf(2));
  // Pull request 73 says that it closes issue 3, and 74 issue 4.
  for (const [pull, issue] of [
    [73, 3],
    [74, 4],
  ] as const) {
    seedPull(f, pull);
    f.db
      .query(
        `INSERT INTO item_edge(p,item,relation,peer_p,peer,assertion_source,source_rev)
          VALUES (?,?,'closes','tracker:github.com',?,'["forge","${SEEN.repositoryId}","closing"]','1')`,
      )
      .run(
        `repo:["github.com","${SEEN.repositoryId}"]`,
        `["pull",${pull}]`,
        `["${SEEN.repositoryId}","${issue}"]`,
      );
  }
  using hub = await open(f, { now: () => NOW });
  damage(f, idOf(2), launch("evidence", 2));
  damage(f, idOf(4), presence);
  const operator = {
    ...access,
    instanceId: hub.fence.instanceId,
    capabilities: ["work.read", "work.operate", "work.merge"],
  } as ViewerAccess;
  // The lists have shown it. That must open no way to act on it.
  await reads(hub)
    .list(everyone)
    .catch(() => undefined);
  const { signal } = new AbortController();
  const verified = () => succeed(undefined);
  const requests = createWorkRequests(
    createRecoveredViewerWorkStore({
      storage: hub,
      verifyAccess: verified,
      repositoryOf: createRecoveredWorkProjection({
        storage: hub,
        repositories: [SEEN],
        now: () => NOW,
      }).repositoryOf,
    }),
  );
  const outcome = async (asked: Promise<{ ok: boolean; code?: string }>) => {
    try {
      const answer = await asked;
      return answer.ok ? "recorded" : answer.code;
    } catch (error) {
      return `failed: ${(error as { code?: string }).code}`;
    }
  };
  const command = (kind: string, workId: string, payload: object) =>
    outcome(
      requests.record(
        operator,
        {
          v: 1,
          id: `${kind}-${workId}`,
          kind,
          payload: { workId, idempotencyKey: `${kind}-${workId}`, ...payload },
        } as never,
        signal,
      ),
    );
  const merge = (n: number) =>
    outcome(
      hub.decideMergeWish(
        {
          v: 1,
          id: `merge-${n}`,
          kind: "merge.wish",
          payload: {
            workId: pullOf(n),
            prNumber: n,
            idempotencyKey: `merge-${n}`,
            mode: "now",
            expectedHeadSha: "a".repeat(40),
            expectedBaseRef: "main",
            expectedEvidenceRevision: 1,
          },
        } as never,
        {
          access: operator,
          repositories: [SEEN],
          computer: true,
          signal,
          verify: verified,
          newId: () => `merge-request-${n}`,
        },
      ),
    );
  const controls = () =>
    f.db.query("SELECT count(*) AS n FROM control_request").get() as {
      n: bigint;
    };
  const [launched, row] = ["failed: storage-error", "failed: invalid-database"];
  for (const [id, damaged] of [
    [idOf(2), launched],
    [idOf(4), row],
  ] as const) {
    const before = controls();
    for (const [kind, payload] of [
      ["work.retry", { attempt: 2, expectedEvidenceRevision: 2 }],
      ["work.hold", { reason: "wait" }],
      ["work.stop", { reason: "stop", scope: "work" }],
    ] as const)
      expect([kind, await command(kind, id, payload)]).toEqual([kind, damaged]);
    expect(controls()).toEqual(before);
  }
  // Publishing looks at the work that opened a pull request and at the issue
  // it closes. A page may leave a damaged one of them out, a decision may not.
  expect([await merge(72), await merge(74)]).toEqual([launched, row]);
  // Beside them each command gets the answer it deserves.
  expect([await merge(71), await merge(73)]).toEqual([
    "stale-revision",
    "stale-revision",
  ]);
  expect(await command("work.hold", idOf(1), { reason: "wait" })).toBe(
    "recorded",
  );
  expect(hub.workItem(idOf(1), [SEEN.repositoryId])).toMatchObject({
    workId: idOf(1),
  });
  expect(() => hub.workItem(idOf(2), [SEEN.repositoryId])).toThrow();
});
