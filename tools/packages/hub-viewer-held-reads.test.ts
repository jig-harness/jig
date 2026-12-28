// Scope: what an open dashboard costs the Hub while it waits for changes,
// counted in statement runs instead of time: a held poll reads at most once a
// second, a small change does not read every item's history again, and the
// effects are walked once whatever the number of repositories.
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sql } from "drizzle-orm/sql";
import {
  forLists,
  type Queries,
} from "../../packages/hub/src/storage/connection.ts";
import { managedProofs } from "../../packages/hub/src/storage/followup.ts";
import { mergesSince } from "../../packages/hub/src/storage/measurement/delivered.ts";
import {
  type Evidence,
  newestSql,
  readEvidence,
} from "../../packages/hub/src/storage/measurement/model.ts";
import { isDisputed } from "../../packages/hub/src/storage/measurement/samples.ts";
import {
  managedNumbers,
  opensPull,
} from "../../packages/hub/src/storage/publication.ts";
import { storedReadinessBody } from "../../packages/hub/src/storage/pull-readiness.ts";
import { storedSettlementBody } from "../../packages/hub/src/storage/pull-settlement.ts";
import { takenNumbers } from "../../packages/hub/src/storage/pull-takeover.ts";
import {
  changeField,
  changeReader,
  KEPT_CHANGES,
  keptChangeTimes,
  sourceChangedAt,
} from "../../packages/hub/src/storage/source-change.ts";
import { completeWorkRead } from "../../packages/hub/src/storage/work-read-rows.ts";
import { HELD_READ_GAP_MS } from "../../packages/hub/src/viewer/feed-reads.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  keepIssue,
  keepPull,
  openWork,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";
import { seedWorkList } from "./hub-work-list-scale-fixture.ts";

/** The headers a signed-in dashboard sends with its reads. */
const page = {
  ...asAlice,
  "x-jig-active-work": "1",
  "x-jig-work-rounds": "1",
  "x-jig-work-identity": "1",
  "x-jig-work-outside": "1",
  "x-jig-inbox-replaced": "1",
};
const VIEWS = ["work", "merge", "inbox", "health"];

/** Every run of a statement, and the rows it gave, by its SQL text, whether
 * it was prepared or taken from a connection's cache. */
function countRuns() {
  const runs = new Map<string, number>();
  const rows = new Map<string, number>();
  const given: { readonly text: string; readonly rows: unknown[] }[] = [];
  const wrapped = new WeakSet<object>();
  type Statement = ReturnType<Database["prepare"]>;
  const count = (statement: Statement, text: string) => {
    if (wrapped.has(statement)) return statement;
    wrapped.add(statement);
    const counted = (run: (...values: never[]) => unknown) =>
      ((...values: never[]) => {
        runs.set(text, (runs.get(text) ?? 0) + 1);
        const found = run.apply(statement, values);
        const gave: unknown[] = Array.isArray(found)
          ? found
          : found
            ? [found]
            : [];
        given.push({ text, rows: gave });
        rows.set(text, (rows.get(text) ?? 0) + gave.length);
        return found;
      }) as never;
    statement.all = counted(statement.all);
    statement.values = counted(statement.values);
    statement.get = counted(statement.get);
    statement.iterate = counted(statement.iterate);
    return statement;
  };
  const { prepare, query } = Database.prototype;
  const spies = [
    spyOn(Database.prototype, "prepare").mockImplementation(function (
      this: Database,
      ...args: Parameters<typeof prepare>
    ) {
      return count(prepare.apply(this, args), String(args[0]));
    } as typeof prepare),
    spyOn(Database.prototype, "query").mockImplementation(function (
      this: Database,
      ...args: Parameters<typeof query>
    ) {
      return count(query.apply(this, args) as Statement, String(args[0]));
    } as typeof query),
  ];
  return {
    runs,
    rows,
    given,
    [Symbol.dispose]: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

/** Each row a statement gives with an item's change time walked that item's
 * confirmations and hints. */
const BODIES = /sourceUpdatedAtMs'\),0\)/;
const histories = (rows: ReadonlyMap<string, number>) => runsOf(rows, BODIES);

/** A statement that reads items' confirmations and hints, or counts them. */
const HISTORY = /sourceUpdatedAtMs'\),0\)|count\(\*\)\|\|':'/;

const runsOf = (runs: ReadonlyMap<string, number>, match: RegExp) =>
  [...runs].filter(([text]) => match.test(text)).reduce((n, [, c]) => n + c, 0);

/** Runs of statements that walk all effects instead of one work item's. */
function effectWalks(hub: TestHub, runs: ReadonlyMap<string, number>) {
  using db = new Database(hub.config.databasePath, { readonly: true });
  return [...runs]
    .filter(([text]) => /effect AS e/.test(text))
    .filter(([text]) =>
      db
        .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${text}`)
        .all()
        .some(
          ({ detail }) =>
            /^(SEARCH|SCAN) e\b/.test(detail) &&
            !/work_id=\?|rowid=\?/.test(detail),
        ),
    )
    .reduce((sum, [, count]) => sum + count, 0);
}

/** How each run that looks for the unsettled effects finds them. */
function unsettledSeeks(hub: TestHub, runs: ReadonlyMap<string, number>) {
  using db = new Database(hub.config.databasePath, { readonly: true });
  return [...runs]
    .filter(([text]) => text.includes("effect AS unsettled"))
    .flatMap(([text, count]) =>
      db
        .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${text}`)
        .all()
        .filter(({ detail }) => / unsettled\b/.test(detail))
        .flatMap(({ detail }) => Array<string>(count).fill(detail)),
    );
}

async function openDashboard(scratch: ReturnType<typeof enrollmentScratch>) {
  const hub = await openWork(scratch);
  seedWorkList(hub, true);
  await hub.admin.allowViewer({
    ...terms,
    repositories: [WIDGETS.repoId, SECRETS.repoId],
    capabilities: ["work.read", "health.read"],
  });
  return hub;
}

interface Batch {
  readonly cursor: string | null;
  readonly updates: readonly { readonly workId: string }[];
}

/** A cursor that has caught up, as a dashboard holds it. */
async function caughtUp(hub: TestHub) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    page,
    frame("viewer.snapshot", { views: VIEWS, limit: 200 }),
  );
  expect(reply.status).toBe(200);
  let { cursor } = reply.payload as unknown as { cursor: string };
  for (let read = 0; read < 5; read++) {
    const batch = await changes(hub, cursor);
    if (!batch.cursor || batch.cursor === cursor) break;
    cursor = batch.cursor;
  }
  return cursor;
}

async function changes(hub: TestHub, cursor: string, waitMs = 0) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/changes",
    page,
    frame("viewer.changes", { cursor, waitMs }),
  );
  expect(reply.status).toBe(200);
  return reply.payload as unknown as Batch;
}

test("reading what changed walks the effects a fixed number of times, not per repository", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openDashboard(scratch);
  let cursor = await caughtUp(hub);
  await keepPull(hub, scratch.clock.now(), undefined, {
    facts: { prNumber: 150, title: "One" },
  });
  using counted = countRuns();
  const batch = await changes(hub, cursor);
  cursor = batch.cursor ?? cursor;
  expect(batch.updates.map(({ workId }) => workId)).toContain(
    `pull:${FORGE}:1001:150`,
  );
  // One walk each finds the openings, the managed pulls and the links of the
  // work, for both repositories together.
  expect(effectWalks(hub, counted.runs)).toBeLessThanOrEqual(3);
  // The Inbox and its next deadline each look for writes under way. The index
  // leads to those few, so the settled ones are not read.
  const seek = "SEARCH unsettled USING INDEX expiry_due (p=? AND status=?)";
  expect(unsettledSeeks(hub, counted.runs)).toEqual([seek, seek]);
}, 60_000);

test("a Work list read again reads the history only of what changed since", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openDashboard(scratch);
  const list = async () => {
    const reply = await ask(
      hub,
      "feed",
      "/feed/work/list",
      page,
      frame("work.list", { filter: {}, limit: 50 }),
    );
    expect(reply.status).toBe(200);
  };
  await list();
  {
    using counted = countRuns();
    await list();
    expect(histories(counted.rows)).toBe(0);
    // The list asks for its items' records in its own read, not item by item.
    expect(runsOf(counted.runs, /AS records/)).toBe(0);
    // No statement of the list reads every record to build an index first.
    using db = new Database(hub.config.databasePath, { readonly: true });
    const planOf = (text: string) => {
      try {
        return db
          .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${text}`)
          .all();
      } catch {
        return []; // A statement of another database.
      }
    };
    const automatic = [...counted.runs.keys()].filter((text) =>
      planOf(text).some(({ detail }) =>
        /^SEARCH e USING AUTOMATIC/.test(detail),
      ),
    );
    expect(automatic).toEqual([]);
  }
  await keepPull(hub, scratch.clock.now(), undefined, {
    facts: { prNumber: 152, title: "Second" },
  });
  using counted = countRuns();
  await list();
  expect(histories(counted.rows)).toBeLessThanOrEqual(2);
}, 60_000);

test("the first Work list reads long histories in parts, with a pause before each", async () => {
  // The Hub starts with no kept times, so the first list reads each history.
  // Records lie scattered over the file, and one statement holds the loop
  // until the disk gave the last of them.
  using scratch = enrollmentScratch();
  await using hub = await openDashboard(scratch);
  const long = [101, 102, 103, 104];
  storeWork(hub, (db) => {
    db.run(
      `WITH RECURSIVE reads(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM reads WHERE n<300)
      INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
      SELECT i.p,'trusted-confirmation',i.item,n,i.item,n,
        json_object('sourceUpdatedAtMs',1000+n)
      FROM reads,source_item AS i WHERE i.source_kind='issue'
        AND i.evidence_rev IN (SELECT value FROM json_each(?))`,
      [JSON.stringify(long)],
    );
    // One item alone has more than a statement may read, in both families,
    // and its newest change is neither its first record nor its last.
    db.run(
      `WITH RECURSIVE reads(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM reads WHERE n<1300)
      INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
      SELECT i.p,CASE WHEN n<=1200 THEN 'trusted-confirmation' ELSE 'connector-hint' END,
        i.item,n,i.item,n,json_object('sourceUpdatedAtMs',9000-abs(n-700))
      FROM reads,source_item AS i WHERE i.source_kind='issue' AND i.evidence_rev=105`,
    );
  });
  const items = long.map((n) => JSON.stringify(["1001", String(n)]));
  const isLong = (row: unknown) =>
    Object.values(row as object).some((value) => items.includes(value));
  using counted = countRuns();
  const reply = await ask(
    hub,
    "feed",
    "/feed/work/list",
    page,
    frame("work.list", { filter: {}, limit: 50 }),
  );
  expect(reply.status).toBe(200);
  const reads = counted.given.filter(({ text }) => HISTORY.test(text));
  expect(reads.length).toBeGreaterThan(0);
  expect(Math.max(...reads.map(({ rows }) => rows.length))).toBeLessThan(201);
  const bodies = reads
    .filter(({ text }) => BODIES.test(text))
    .map(({ rows }) => rows.filter(isLong).length);
  // Two of them have more records together than one statement may read.
  expect(bodies.reduce((sum, n) => sum + n, 0)).toBe(long.length);
  expect(Math.max(...bodies)).toBe(1);

  // Between two pauses runs no more than one of these statements.
  kept = keptChangeTimes();
  using db = readers(hub.config.databasePath);
  const listed = db.plain.all<{ p: string; item: string }>(
    sql`SELECT p,item FROM source_item WHERE source_kind='issue' ORDER BY evidence_rev LIMIT 200`,
  );
  const reading = changeReader(db.pinned, undefined, listed);
  const pieces: number[] = [];
  let changeOf: ReturnType<typeof changeReader> extends Generator<void, infer T>
    ? T
    : never;
  for (let isDone = false; !isDone; ) {
    const before = counted.given.length;
    const next = reading.next();
    isDone = next.done === true;
    if (next.done) changeOf = next.value;
    pieces.push(
      counted.given.slice(before).filter(({ text }) => HISTORY.test(text))
        .length,
    );
  }
  expect(pieces.length).toBeGreaterThan(long.length);
  expect(Math.max(...pieces)).toBe(1);
  for (const { p, item } of listed)
    expect(changeOf?.(p, item)).toEqual(sourceChangedAt(db.plain, p, item));
  expect(changeOf?.("tracker:github.com", '["1001","105"]')).toBe(9000n);
  // Its records came 500 at a time: three parts and an end, one and an end.
  const parts = counted.given.filter(({ text }) => /LIMIT/.test(text));
  expect(parts.filter(({ text }) => BODIES.test(text)).length).toBe(2 * 6);
}, 60_000);

test("a time that damage made a text counts the same in one part and in several", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const p = "tracker:github.com";
  // The first record and the last one are damaged, in either order.
  const texts = [
    ["first", "later"],
    ["later", "first"],
  ];
  const items = [499, 500, 501, 1001].flatMap((length) =>
    texts.map(([first, last]) => ({
      p,
      item: `${length} ${first}`,
      length,
      first,
      last,
    })),
  );
  storeWork(hub, (db) => {
    for (const { item, length, first, last } of items)
      db.run(
        `WITH RECURSIVE reads(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM reads WHERE n<?1)
        INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
        SELECT ?2,'trusted-confirmation',?3,n,'b',n,
          json_object('sourceUpdatedAtMs',CASE n WHEN 1 THEN ?4 WHEN ?1 THEN ?5 ELSE 1000+n END)
        FROM reads`,
        [length, p, item, first, last] as never,
      );
  });
  kept = keptChangeTimes();
  using db = readers(hub.config.databasePath);
  const changeOf = completeWorkRead(changeReader(db.pinned, undefined, items));
  for (const { item } of items) {
    expect(sourceChangedAt(db.plain, p, item)).toEqual("later" as never);
    expect(changeOf?.(p, item)).toEqual("later" as never);
  }
}, 60_000);

test("a record that does not parse costs its part no neighbour and no pause", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const p = "tracker:github.com";
  // Two items of 200 records share a part. The long one takes three.
  const items = Array.from({ length: 9 }, (_, n) => ({
    p,
    item: `item ${n}`,
    length: n === 8 ? 1_300 : 200,
  }));
  const damaged = new Map([
    ["item 0", 1],
    ["item 3", 77],
    ["item 4", 200],
    ["item 5", 100],
    ["item 8", 700],
  ]);
  storeWork(hub, (db) => {
    for (const { item, length } of items)
      db.run(
        `WITH RECURSIVE reads(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM reads WHERE n<?1)
        INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
        SELECT ?2,'trusted-confirmation',?3,n,'b',n,
          CASE n WHEN ?4 THEN '{"sourceUpdatedAtMs":17 cut' ELSE '{"sourceUpdatedAtMs":5}' END
        FROM reads`,
        [length, p, item, damaged.get(item) ?? 0] as never,
      );
  });
  kept = keptChangeTimes();
  using db = readers(hub.config.databasePath);
  using counted = countRuns();
  // Only a list goes on past such a record. Everybody else is refused.
  expect(() =>
    completeWorkRead(changeReader(db.pinned, undefined, items)),
  ).toThrow("malformed JSON");
  const lists = forLists(db.pinned, () => undefined);
  const reading = changeReader(lists, undefined, items);
  const pieces: number[] = [];
  let next: ReturnType<typeof reading.next>;
  do {
    const before = counted.given.length;
    next = reading.next();
    pieces.push(counted.given.length - before);
  } while (!next.done);
  expect(Math.max(...pieces)).toBe(1);
  const changeOf = next.value;
  for (const { item } of items) {
    const at = changeOf?.(p, item) ?? null;
    expect([item, typeof at === "string"]).toEqual([item, damaged.has(item)]);
    if (!damaged.has(item)) expect(at).toBe(5n);
  }
  // Only what can be read is kept, so that a repair shows at the next read.
  expect(kept.size).toBe(items.length - damaged.size);
}, 60_000);

test("a burst of decisions the viewer cannot see wakes its held poll at most once a second", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openDashboard(scratch);
  await hub.admin.allowViewer({
    ...terms,
    repositories: [WIDGETS.repoId],
    capabilities: ["work.read", "health.read"],
  });
  const cursor = await caughtUp(hub);
  using counted = countRuns();
  const held = changes(hub, cursor, 2 * HELD_READ_GAP_MS);
  const burst = Array.from({ length: 6 }, (_, index) => index);
  // One decision about every 150 ms: each would be one read of its own.
  for (const index of burst) {
    await keepPull(hub, scratch.clock.now(), undefined, {
      repository: SECRETS,
      facts: { prNumber: 900 + index, title: `Unseen ${index}` },
    });
    await Bun.sleep(HELD_READ_GAP_MS / 7);
  }
  const batch = await held;
  expect(batch.updates).toEqual([]);
  // Each read of the held poll that cannot reuse the last one asks when the
  // dashboard's next deadline falls.
  const reads = runsOf(counted.runs, /SELECT min\(at\) AS at FROM \(/);
  expect(reads).toBeGreaterThan(0);
  expect(reads).toBeLessThanOrEqual(burst.length / 2);
}, 60_000);

/** The managed pulls of each repository read on their own, as before. */
function managedProofsOneByOne(db: Queries, repositoryIds: readonly string[]) {
  const scopes = db.all<{ p: string; forge: string; repo: string }>(sql`
    SELECT p,json_extract(substr(p,6),'$[0]') AS forge,
      json_extract(substr(p,6),'$[1]') AS repo FROM partition_head
    WHERE p>='repo:' AND p<'repo;' AND json_extract(substr(p,6),'$[1]') IN
      (SELECT value FROM json_each(${JSON.stringify(repositoryIds)}))`);
  return scopes.flatMap(({ p, forge, repo }) =>
    db.all(sql`
      SELECT i.p AS partition,i.item,${storedSettlementBody} AS settlement,
        ${storedReadinessBody} AS readiness,
        CAST(i.pr_number AS TEXT) IN (${takenNumbers(p)}) AS taken,
        EXISTS (SELECT 1 FROM attempt a WHERE a.p='work'
          AND a.work_id='pull:' || ${forge} || ':' || ${repo} || ':' || i.pr_number) AS attempted
      FROM (${managedNumbers(forge, repo)}) AS managed
      CROSS JOIN source_item AS i ON i.p=${p} AND i.repo=${repo}
        AND i.pr_number=CAST(managed.number AS INTEGER)
        AND CAST(i.pr_number AS TEXT)=CAST(managed.number AS TEXT)
      WHERE i.source_state IS NOT 'closed' OR json_extract(${storedSettlementBody},'$.outcome')='merged'`),
  );
}

/** The kept times of the one database a test reads, as its Hub keeps them. */
let kept = keptChangeTimes();

function readers(path: string) {
  const stored = new Database(path, { readonly: true, safeIntegers: true });
  const plain: Queries = drizzle(stored);
  const pinned: Queries = {
    all: plain.all.bind(plain),
    run: plain.run.bind(plain),
    pinned: new Map([[KEPT_CHANGES, kept]]),
  };
  return { plain, pinned, [Symbol.dispose]: () => stored.close() };
}

test("one walk over the effects finds what one walk per repository found", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openDashboard(scratch);
  const numbers = [7, 99, 100, 101, 500, 1098, 1099, 5000];
  const compare = () => {
    using db = readers(hub.config.databasePath);
    for (const ids of [["1001"], ["1002"], ["1001", "1002"], ["9999"]])
      expect(managedProofs(db.plain, ids)).toEqual(
        managedProofsOneByOne(db.plain, ids) as never,
      );
    for (const repo of ["1001", "1002", "9999"])
      for (const number of numbers) {
        const opened = (reader: Queries) =>
          reader
            .all<{ id: bigint }>(
              sql`SELECT e.rowid AS id FROM effect AS e
                WHERE ${opensPull(reader, `pull:${FORGE}:${repo}:${number}`)}
                ORDER BY e.rowid`,
            )
            .map(({ id }) => id);
        expect(opened(db.pinned)).toEqual(opened(db.plain));
      }
  };
  compare();
  // A pull an owner handed over, and one the source closed after its merge.
  storeWork(hub, (db) => {
    db.run(
      `INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
       SELECT p,'pull-takeover','["pull",1098]',1,'issue:x',1,'{}' FROM partition_head
       WHERE p>='repo:' AND p<'repo;' LIMIT 1`,
    );
    db.run(
      `UPDATE source_item SET source_state='closed' WHERE source_kind='pull' AND pr_number=101`,
    );
  });
  compare();
  // A repository the Hub no longer keeps.
  storeWork(hub, (db) => {
    db.run(
      `DELETE FROM partition_head WHERE p>='repo:' AND p<'repo;'
        AND json_extract(substr(p,6),'$[1]')='1001'`,
    );
  });
  compare();
}, 60_000);

test("a kept change time is the one the history gives, over random histories", async () => {
  // A reader per check, as each viewer read pins its own position.
  kept = keptChangeTimes();
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const partition = "tracker:github.com";
  const items = ['["1001","1"]', '["1001","2"]', '["1001","3"]'];
  const families = ["trusted-confirmation", "connector-hint", "approval"];
  let seed = 7;
  const random = (below: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % below;
  };
  for (let step = 0; step < 300; step++) {
    const item = items[random(items.length)] ?? "";
    const family = families[random(families.length)] ?? "";
    storeWork(hub, (db) => {
      // Confirmations and hints are only ever added; other records of the
      // same item come and go.
      if (family === "approval" && random(2) === 0)
        db.run(
          `DELETE FROM event_record WHERE rowid=(SELECT max(rowid) FROM event_record
             WHERE p=? AND entity=? AND family=?)`,
          [partition, item, family],
        );
      else {
        const updated = random(3) === 0 ? 0 : 1_000 + random(10_000);
        db.run(
          `INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
           VALUES (?,?,?,(SELECT COALESCE(MAX(revision),0)+1 FROM event_record
             WHERE p=? AND family=? AND entity=?),'b',?,?)`,
          [
            partition,
            family,
            item,
            partition,
            family,
            item,
            500 + random(10_000),
            JSON.stringify(updated ? { sourceUpdatedAtMs: updated } : {}),
          ],
        );
      }
    });
    using db = readers(hub.config.databasePath);
    // A list keeps the times of all its items through one statement.
    const listed = completeWorkRead(
      changeReader(
        db.pinned,
        undefined,
        db.pinned.all<{ p: string; item: string }>(
          sql`SELECT i.p,i.item,${changeField(db.pinned, undefined)} FROM (SELECT ${partition} AS p,
            value AS item FROM json_each(${JSON.stringify(items)})) AS i`,
        ),
      ),
    );
    for (const each of items) {
      const direct = sourceChangedAt(db.plain, partition, each);
      expect(listed?.(partition, each)).toEqual(direct);
      expect(sourceChangedAt(db.pinned, partition, each)).toEqual(direct);
    }
  }
}, 60_000);

test("two Hubs of one instance and generation in one process keep their own change times", async () => {
  // Both test Hubs are instance "hub", generation 1, with records of the same
  // count, revision and row; only the source's time differs.
  using one = enrollmentScratch();
  using two = enrollmentScratch();
  await using first = await openWork(one);
  await using second = await openWork(two);
  const workId = `issue:${FORGE}:${WIDGETS.repositoryId}:7`;
  const atMs = one.clock.now();
  await keepIssue(first, workId, atMs);
  await keepIssue(second, workId, atMs + 3_600_000);
  const shown = async (hub: TestHub) => {
    const reply = await ask(
      hub,
      "feed",
      "/feed/work/list",
      page,
      frame("work.list", { filter: {}, limit: 50 }),
    );
    expect(reply.status).toBe(200);
    return JSON.stringify(reply.payload);
  };
  const before = await shown(first);
  expect(before).toContain(workId);
  // The second Hub's item changed an hour later, so its answer differs.
  const after = await shown(second);
  expect(after).toContain(workId);
  expect(after).not.toBe(before);
  expect(await shown(first)).toBe(before);
}, 60_000);

/** The merges of a window read from the whole table, as before. */
function mergesFromEveryObservation(db: Queries, sinceMs: number) {
  const first = new Map<string, Evidence>();
  for (const merge of readEvidence(
    db,
    sql`o.source='forge-landed' AND o.occurred_ms>=${sinceMs} AND ${newestSql}`,
  )) {
    if (isDisputed(merge) || merge.occurredAtMs === null) continue;
    const key = `${merge.partition} ${merge.binding}`;
    const seen = first.get(key);
    if (!seen || (seen.occurredAtMs ?? 0) > merge.occurredAtMs)
      first.set(key, merge);
  }
  return [...first.values()].sort(
    (a, b) => (b.occurredAtMs ?? 0) - (a.occurredAtMs ?? 0),
  );
}

test("Health finds a window's merges by key and as a read of every observation did", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  // Two kept repositories, one the Hub no longer keeps, and the work.
  const partitions = [
    'repo:["github.com","1001"]',
    'repo:["github.com","1002"]',
    'repo:["github.com","9999"]',
    "work",
  ];
  const sources = ["forge-landed", "forge-landed", "forge-review-page", "ci"];
  let seed = 11;
  const random = (below: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % below;
  };
  storeWork(hub, (db) => {
    const insert = db.prepare(
      `INSERT OR IGNORE INTO observation (p,source,event_id,revision,binding,
         occurred_ms,observed_ms,coverage,details) VALUES (?,?,?,?,?,?,?,?,?)`,
    );
    for (let row = 0; row < 600; row++)
      insert.run(
        partitions[random(partitions.length)] ?? "work",
        sources[random(sources.length)] ?? "ci",
        `event-${random(200)}`,
        1 + random(2),
        `["pull",${random(12)}]`,
        // Few enough times that several merges share one.
        random(5) === 0 ? null : 1_000 + random(20) * 500,
        5_000,
        "complete",
        random(6) === 0 ? '{"disputedBy":"other"}' : "{}",
      );
  });
  using db = readers(hub.config.databasePath);
  for (const sinceMs of [0, 1_000, 5_000, 9_000, 20_000]) {
    const found = completeWorkRead(mergesSince(db.plain, sinceMs));
    expect(found).toEqual(mergesFromEveryObservation(db.plain, sinceMs));
    for (const part of [1, 2, 3])
      expect(completeWorkRead(mergesSince(db.plain, sinceMs, part))).toEqual(
        found,
      );
    if (sinceMs === 1_000) expect(found.length).toBeGreaterThan(2);
  }
  // No statement reads the whole table of observations.
  using counted = countRuns();
  completeWorkRead(mergesSince(db.plain, 1_000));
  using plans = new Database(hub.config.databasePath, { readonly: true });
  const walks = [...counted.runs.keys()]
    .filter((text) => text.includes("forge-landed"))
    .flatMap((text) =>
      plans
        .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${text}`)
        .all()
        .filter(({ detail }) => /^SCAN o\b/.test(detail)),
    );
  expect(walks).toEqual([]);
}, 60_000);
