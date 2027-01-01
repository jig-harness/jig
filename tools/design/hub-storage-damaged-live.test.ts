// Scope: what an open page is told, on each engine, while a stored record is
// damaged: a record of the item that changed, one that links it to another, or
// one that says when a page has to look again. Time goes on between the page and
// each question.
import { expect, test } from "bun:test";
import { readChangesInSlices } from "../../packages/hub/src/adapters/viewer/feed-read-slices.ts";
import { REPAIR_READ_BOUND_MS } from "../../packages/hub/src/drives/round.ts";
import { HubStorageError } from "../../packages/hub/src/storage/connection.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import {
  type NoticeReads,
  noticeReader,
} from "../../packages/hub/src/storage/notice-reads.ts";
import {
  access,
  BROKEN,
  damage,
  HIDDEN,
  idOf,
  ids,
  launch,
  marked,
  NOW,
  offer,
  opening,
  others,
  pullOf,
  type Rows,
  seed,
  seedAll,
  seedForge,
  seedMerged,
  seedOffers,
  seedPull,
  SEEN,
  takeover,
} from "./hub-damaged-work-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

type ReadViewer = RecoveredHubStorage["readViewer"];

/** How long after the page was loaded it asks. Time goes on between the two, as
 * it does for a person: a page whose clock stands still is asked less. */
const LATER = [1, 60_000, REPAIR_READ_BOUND_MS + 1];

/** What a page that was open at `cursorPosition` is told so much later. */
async function toldSince(
  hub: RecoveredHubStorage,
  cursorPosition: ReturnType<RecoveredHubStorage["feedPosition"]>,
  afterMs: number,
  readViewer = hub.readViewer,
) {
  const { found } = await readChangesInSlices({
    storage: { feedPosition: hub.feedPosition, readViewer },
    now: () => NOW + afterMs,
    repositories: [SEEN],
    repositoryIds: [SEEN.repositoryId],
    scoped: [SEEN.repositoryId],
    query: { views: ["work"] } as never,
    access: access as never,
    owner: {} as never,
    cursorPosition,
    options: {},
    signal: new AbortController().signal,
  });
  return (found?.deltas ?? []).flatMap((delta) =>
    "row" in delta ? [delta.row] : [],
  );
}

test("a change of a damaged item reaches a page that is open", async () => {
  using f = recoveryFixture();
  seed(f, [1, 2, 3]);
  using hub = await open(f, { now: () => NOW });
  damage(f, idOf(2), launch("evidence", 2));
  // The journal says that two items changed.
  const work = new Map([1, 2].map((n) => [idOf(n), []] as const));
  const readViewer: ReadViewer = (at, run, ...more) =>
    hub.readViewer(
      at,
      (view, turn) =>
        run(
          { ...view, feedChangesInSlices: async () => ({ work }) as never },
          turn,
        ),
      ...more,
    );
  for (const ms of LATER) {
    const rows = await toldSince(hub, hub.feedPosition(NOW), ms, readViewer);
    expect(ids(rows).sort()).toEqual([idOf(1), idOf(2)]);
    expect(marked(rows)).toEqual([idOf(2)]);
  }
});

/** The newest decision changed these, and nothing else. What comes back is the
 * place just before it. */
function changed(
  { db }: ReturnType<typeof recoveryFixture>,
  hub: RecoveredHubStorage,
  ...items: string[]
) {
  const position = hub.feedPosition(NOW);
  const entry = { items, work: [], targets: [], left: {}, unlinked: {} };
  db.exec("DELETE FROM stream_delta WHERE p='work' AND audience='viewer'");
  db.query(
    `INSERT INTO stream_delta(p,audience,stream_seq,part,revision,binding,delta)
      VALUES ('work','viewer',?,0,1,'',?)`,
  ).run(position.serial, JSON.stringify(entry));
  return { ...position, serial: position.serial - 1 };
}

test("an open page is told of a change beside a damaged link between an issue and its pull request", async () => {
  using f = recoveryFixture();
  seedAll(f);
  seed(f, [8], HIDDEN);
  seedMerged(f, 92, idOf(8, HIDDEN), HIDDEN);
  seedOffers(f);
  using hub = await open(f, { now: () => NOW });
  for (const repository of [SEEN, HIDDEN]) seedForge(f, repository);
  for (const [record, hurt, pair] of [
    [offer, idOf(1), [idOf(1), pullOf(71)]],
    [takeover, pullOf(73), [idOf(3), pullOf(73)]],
  ] as const)
    for (const one of pair) {
      const since = changed(f, hub, one, idOf(5));
      for (const ms of LATER) {
        const before = await toldSince(hub, since, ms);
        // Nothing but the damaged record leads from one to the other.
        if (ms === 1)
          expect(ids(before).sort()).toEqual([idOf(5), ...pair].sort());
        expect(marked(before)).toEqual([]);
        const healthy = damage(f, hurt, record);
        const found = await toldSince(hub, since, ms);
        expect(ids(found)).toEqual(expect.arrayContaining([one, idOf(5)]));
        expect(others(found, ...pair)).toEqual(others(before, ...pair));
        expect(pair).toEqual(expect.arrayContaining(marked(found)));
        damage(f, hurt, record, healthy);
        expect(await toldSince(hub, since, ms)).toEqual(before);
      }
    }
  const past: ReadViewer = (at, run, signal, givesWay) =>
    hub.readViewer(at, run, signal, givesWay, true);
  const since = changed(f, hub, idOf(1), idOf(5));
  // Every opening is looked through, so one that is damaged is nobody's own.
  for (const opener of [idOf(2), idOf(8, HIDDEN)])
    for (const column of ["evidence", "target_body"]) {
      const healthy = damage(f, opener, opening(column));
      for (const ms of LATER)
        await expect(toldSince(hub, since, ms)).rejects.toMatchObject({
          code: "storage-error",
        });
      damage(f, opener, opening(column), healthy);
    }
  // A failure of the store is no damage, also in the read that goes past it.
  damage(f, idOf(1), offer);
  for (const ms of LATER)
    expect(ids(await toldSince(hub, since, ms, past))).toContain(idOf(5));
  f.db.exec("ALTER TABLE attempt_recovery RENAME TO attempt_recovery_away");
  for (const ms of LATER)
    await expect(toldSince(hub, since, ms, past)).rejects.toMatchObject({
      code: "storage-error",
    });
  f.db.exec("ALTER TABLE attempt_recovery_away RENAME TO attempt_recovery");
});

/** In half a minute each of these asks an open page to look again. */
const DUE = NOW + 30_000;
const HEAD = "a".repeat(40);
const startedAt = DUE - REPAIR_READ_BOUND_MS;
const DEADLINES: readonly (readonly [string, string, object])[] = [
  [
    "the last read of a pull request, with a comment that counts for a while",
    "pull-readiness",
    { facts: { reviewPermissionPoints: [{ expiresAtMs: DUE }] } },
  ],
  [
    "the last read of a pull request, with a wait of its round",
    "pull-readiness",
    { headSha: HEAD, roundWait: { since: startedAt } },
  ],
  [
    "a read of a pull request without an answer",
    "readiness-attempt",
    { headSha: HEAD, since: DUE - 600_000 },
  ],
  [
    "a standing wait of a round",
    "round-standing-wait",
    { headSha: HEAD, waits: [{ since: startedAt }] },
  ],
  ["the wait of a follow-up", "followup-wait", { untilMs: DUE }],
  [
    "a handover, while the right of a machine ends",
    "pull-takeover",
    { branch: "b", baseBranch: "main", actor: "person" },
  ],
];

for (const repository of [SEEN, HIDDEN]) {
  const where = repository === SEEN ? "" : " of a hidden repository";
  const own = `repo:["github.com","${repository.repositoryId}"]`;
  const pull = (n: number) => `pull:github.com:${repository.repositoryId}:${n}`;

  for (const [name, family, body] of DEADLINES)
    test(`an open page goes on past ${name}${where}, and looks again at every other item`, async () => {
      using f = recoveryFixture();
      seed(f, [3, 4, 5]);
      seed(f, [3, 4], HIDDEN);
      for (const n of [81, 82]) seedPull(f, n, undefined, repository);
      f.db
        .query(
          "UPDATE source_item SET head_sha=?,readiness_expires=? WHERE source_kind='pull'",
        )
        .run(HEAD, NOW + 2 * REPAIR_READ_BOUND_MS);
      using hub = await open(f, { now: () => NOW });
      for (const one of [SEEN, HIDDEN]) seedForge(f, one);
      const isPull = family !== "followup-wait";
      const entity = (n: number) => (isPull ? `["pull",${n}]` : pull(n));
      const write = f.db.query(
        "INSERT INTO event_record VALUES (?,?,?,1,?,?,?)",
      );
      for (const n of [81, 82]) {
        const issue = idOf(n - 78, repository);
        const whole = { version: 1, repo: repository.repoId, issue, ...body };
        write.run(
          ...[isPull ? own : "work", family, entity(n), issue, NOW - 1],
          JSON.stringify(whole),
        );
      }
      f.db
        .query(
          "INSERT INTO access_revision VALUES ('work','host',1,'b','d',?,?,1)",
        )
        .run(
          JSON.stringify({ scope: [`repository:${repository.repoId}`] }),
          family === "pull-takeover" ? DUE : NOW - 1,
        );
      const since = changed(f, hub, idOf(5));
      const look = async () => {
        const found: Rows[] = [];
        for (const ms of LATER) found.push(await toldSince(hub, since, ms));
        return found;
      };
      const before = await look();
      const due = repository === SEEN ? [pull(81), pull(82)] : [];
      for (const [n, rows] of before.entries()) {
        expect(ids(rows)).toContain(idOf(5));
        const woken = ids(rows).filter((id) => id.startsWith("pull:"));
        expect(woken.sort()).toEqual(n ? due : []);
      }
      const record = (_id: string) =>
        [
          `UPDATE event_record SET body=? WHERE family='${family}' AND entity=?`,
          entity(81),
        ] as const;
      const healthy = damage(f, pull(81), record);
      // The damaged one leads to nothing here. Every other item arrives.
      const gone = [pull(81), idOf(3, repository)];
      for (const [n, rows] of (await look()).entries())
        expect(rows).toEqual(others(before[n] ?? [], ...gone));
      damage(f, pull(81), record, healthy);
      expect(await look()).toEqual(before);
    });
}

test("an open page is told of an issue while a request for one more round can't be read", async () => {
  using f = recoveryFixture();
  seed(f, [5]);
  seedPull(f, 81);
  using hub = await open(f, { now: () => NOW });
  seedForge(f);
  const partition = `repo:["github.com","${SEEN.repositoryId}"]`;
  f.db
    .query("INSERT INTO work_order VALUES ('work',?,?,1,1,NULL,1,'{}')")
    .run(pullOf(81), JSON.stringify([partition, '["pull",81]']));
  f.db
    .query(
      "INSERT INTO control_request VALUES ('work','again',?,'retry','person',1,?,NULL)",
    )
    .run(pullOf(81), BROKEN);
  const since = changed(f, hub, idOf(5));
  for (const ms of LATER)
    expect(ids(await toldSince(hub, since, ms))).toEqual([idOf(5)]);
});

/** Each item as the notices to devices read it. */
function noticed(hub: RecoveredHubStorage, ...items: string[]) {
  using past = hub.noticeReads(NOW);
  return items.map((id) =>
    past.read(
      id,
      hub,
      (reads) => reads.workItem(id, [SEEN.repositoryId])?.workId,
    ),
  );
}

test("the notices to devices go past the damaged item alone, and a failure of the store ends them", async () => {
  using f = recoveryFixture();
  seedAll(f);
  seedOffers(f);
  const told: string[] = [];
  using hub = await open(f, {
    now: () => NOW,
    onUnreadableWork: ({ workId }) => void told.push(workId),
  });
  seedForge(f);
  const all = [pullOf(71), pullOf(73), idOf(5)];
  expect(noticed(hub, ...all)).toEqual(all);
  for (const [hurt, record, pull] of [
    [idOf(1), offer, pullOf(71)],
    [pullOf(73), takeover, pullOf(73)],
  ] as const) {
    told.length = 0;
    const healthy = damage(f, hurt, record);
    expect(noticed(hub, ...all)).toEqual(
      all.map((id) => (id === pull ? "unreadable" : id)),
    );
    expect(new Set(told).has(idOf(5))).toBe(false);
    damage(f, hurt, record, healthy);
    expect(noticed(hub, ...all)).toEqual(all);
  }
  damage(f, idOf(1), offer);
  told.length = 0;
  for (const column of ["evidence", "target_body"]) {
    const healthy = damage(f, idOf(2), opening(column));
    expect(() => noticed(hub, ...all)).toThrow(
      expect.objectContaining({ code: "storage-error" }),
    );
    damage(f, idOf(2), opening(column), healthy);
  }
  f.db.exec("ALTER TABLE attempt_recovery RENAME TO attempt_recovery_away");
  expect(() => noticed(hub, ...all)).toThrow(
    expect.objectContaining({ code: "storage-error" }),
  );
  f.db.exec("ALTER TABLE attempt_recovery_away RENAME TO attempt_recovery");
  // Nor is one that is over when the item could be asked for again.
  const away = {
    ...hub,
    workItem: () => {
      throw new HubStorageError("storage-error", "the connection is lost");
    },
  };
  using past = hub.noticeReads(NOW);
  expect(() =>
    past.read(idOf(5), away, ({ workItem }) => workItem(idOf(5), [])),
  ).toThrow("the connection is lost");
  expect(told).toEqual([]);
  expect(noticed(hub, ...all)).toEqual(["unreadable", pullOf(73), idOf(5)]);
});

test("an item whose own records are whole is no damaged one for the notices, beside one that links to it", async () => {
  using f = recoveryFixture();
  seedAll(f);
  seedOffers(f);
  const told: string[] = [];
  using hub = await open(f, {
    now: () => NOW,
    onUnreadableWork: ({ workId }) => void told.push(workId),
  });
  seedForge(f);
  f.db.exec("UPDATE attempt SET terminal='completed' WHERE attempt_no=2");
  f.db
    .query("INSERT INTO item_edge VALUES (?,?,'damaged',?,?,'source',1)")
    .run(
      `repo:["github.com","${SEEN.repositoryId}"]`,
      '["pull",73]',
      "tracker:github.com",
      JSON.stringify([SEEN.repositoryId, "1"]),
    );
  // Without the second read its notices would end at the other item's link.
  expect(() => hub.workItem(idOf(1), [SEEN.repositoryId])).toThrow();
  damage(f, pullOf(73), takeover);
  expect(noticed(hub, pullOf(73), idOf(1))).toEqual(["unreadable", idOf(1)]);
  expect(told).toEqual([pullOf(73)]);
});

test("the notices open one reader for all damaged items, only when they need it, and close it", () => {
  const calls: string[] = [];
  const db = { run: () => undefined, all: () => [] } as never;
  const reads = noticeReader(
    () => {
      calls.push("open");
      return { db, rows: () => [], close: () => void calls.push("close") };
    },
    () => false,
    () => undefined,
  );
  const strict = {} as NoticeReads;
  {
    using past = reads(NOW);
    expect(past.read(idOf(1), strict, () => "healthy")).toBe("healthy");
    expect(calls).toEqual([]);
    for (const id of [idOf(2), idOf(3)])
      expect(
        past.read(id, strict, (asked) => {
          if (asked === strict)
            throw new HubStorageError("invalid-database", "a damaged record");
          return "past it";
        }),
      ).toBe("past it");
    expect(calls).toEqual(["open"]);
  }
  expect(calls).toEqual(["open", "close"]);
});
