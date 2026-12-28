// Scope: damaged records of work items, on each engine. An item with a record
// that no longer parses stays in `work.list` and on the Work page as one that
// can't be read, every other item is as it was, and a failure of the store
// itself still ends the read.
import { Database, type SQLiteError } from "bun:sqlite";
import { expect, test } from "bun:test";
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
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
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
  const { DamagedDatabase, HubStorageError, isUnreadableRecord } = await import(
    "../../packages/hub/src/storage/connection.ts"
  );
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
