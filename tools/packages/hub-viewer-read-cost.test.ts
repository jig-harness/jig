// Scope: what a dashboard's snapshot reads, counted in reads and by their plans
// instead of in time, so that it stays small on a hub with a long history.
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import { createFirstHealth } from "../../packages/hub/src/adapters/viewer/feed-health.ts";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { hostWord } from "../../packages/hub/src/storage/host.ts";
import { hostCapacityStorage } from "../../packages/hub/src/storage/host-capacity.ts";
import { SNAPSHOT_LIFETIME_MS } from "../../packages/hub/src/storage/index.ts";
import { workItemOperations } from "../../packages/hub/src/storage/work-items.ts";
import type { ViewerSnapshotReply } from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  MINUTE,
  openWork,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";
import {
  manageListedPulls,
  seedWorkList,
} from "./hub-work-list-scale-fixture.ts";

const active = { ...asAlice, "x-jig-active-work": "1" };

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

async function snapshot(hub: TestHub, payload: object) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    active,
    frame("viewer.snapshot", {
      views: ["work", "merge", "inbox", "health"],
      ...payload,
    }),
  );
  expect(reply.status).toBe(200);
  return reply.payload as unknown as ViewerSnapshotReply["payload"];
}

/** Every run of a statement that answers with rows, by its SQL text. */
function countRuns() {
  const runs = new Map<string, number>();
  const prepare = Database.prototype.prepare;
  const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (
    this: Database,
    ...args: Parameters<typeof prepare>
  ) {
    const statement = prepare.apply(this, args);
    const [text] = args;
    const counted = (run: (...values: never[]) => unknown) =>
      ((...values: never[]) => {
        runs.set(text, (runs.get(text) ?? 0) + 1);
        return run.apply(statement, values);
      }) as never;
    statement.all = counted(statement.all);
    statement.values = counted(statement.values);
    return statement;
  } as typeof prepare);
  return { runs, [Symbol.dispose]: () => spy.mockRestore() };
}

/** Runs that visit all effects of the hub, not those of one work item. */
function effectWalks(hub: TestHub, runs: ReadonlyMap<string, number>) {
  using db = new Database(hub.config.databasePath, { readonly: true });
  return [...runs]
    .filter(([text]) => text.includes("effect AS e"))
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

test("a dashboard with 1,000 pulls of its own reads the opening effects a fixed number of times", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openDashboard(scratch);
  using counted = countRuns();
  const { page } = await snapshot(hub, { limit: 200 });
  expect(page.totalEstimate).toBeGreaterThanOrEqual(999);
  const walks = effectWalks(hub, counted.runs);
  expect(walks).toBeGreaterThan(0);
  expect(walks).toBeLessThan(20);
}, 60_000);

test.each(["a pull request's own facts", "a request for one more round"])(
  "a dashboard past %s that can't be read asks for the rounds a fixed number of times",
  async (damaged) => {
    using scratch = enrollmentScratch();
    await using hub = await openDashboard(scratch);
    manageListedPulls(hub, scratch.clock.now());
    storeWork(hub, (db) => {
      db.run("PRAGMA wal_autocheckpoint=0");
      db.run(
        damaged === "a request for one more round"
          ? `INSERT INTO control_request VALUES ('work','again',
              'pull:github.com:1001:100','retry','person',1,'{ broken',NULL)`
          : `UPDATE source_item SET presence='{ broken'
              WHERE item='["pull",100]'`,
      );
    });
    using counted = countRuns();
    await snapshot(hub, { limit: 200 });
    const asked = [...counted.runs]
      .filter(([text]) => text.includes("IS NOT NULL AS stopped"))
      .reduce((sum, [, count]) => sum + count, 0);
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThan(10);
  },
  60_000,
);

test("a pinned reader gives the same work as one that looks every opening up", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openDashboard(scratch);
  using stored = new Database(hub.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  const plain: Queries = drizzle(stored);
  const pinned: Queries = {
    all: plain.all.bind(plain),
    run: plain.run.bind(plain),
    pinned: new Map(),
  };
  const none = <Row>(): Iterable<Row> => [];
  const [expected, found] = [plain, pinned].map((db) => {
    const { workItem } = workItemOperations(db, scratch.clock.now, none);
    return [7, 100, 101, 298, 299, 1098, 5000].map((number) =>
      workItem(`pull:github.com:1001:${number}`, ["1001"]),
    );
  });
  expect(found).toEqual(expected);
  expect(found?.filter((work) => work !== undefined).length).toBeGreaterThan(4);
  // The openings of one repository say nothing of another one's pull.
  expect(
    workItemOperations(pinned, scratch.clock.now, none).workItem(
      "pull:github.com:1001:100",
      ["1002"],
    ),
  ).toBeUndefined();
});

test("a later page carries the first page's Health and reads none itself", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openDashboard(scratch);
  const first = await snapshot(hub, { limit: 1 });
  expect(first.page.nextCursor).toBeString();
  storeWork(hub, (db) => {
    db.run("UPDATE instance_root SET quarantine_until=?", [
      scratch.clock.now() + MINUTE,
    ]);
  });
  using counted = countRuns();
  const second = await snapshot(hub, {
    limit: 1,
    pageCursor: first.page.nextCursor,
  });
  expect(second.rows).toHaveLength(1);
  expect(second.health).toEqual(first.health);
  expect(
    [...counted.runs.keys()].filter((text) =>
      /quarantine_until|status='escalated'|'host-status'/.test(text),
    ),
  ).toEqual([]);
  // The next snapshot tells of the change.
  expect((await snapshot(hub, { limit: 1 })).health.quarantineActive).toBe(
    true,
  );
}, 60_000);

test("the first page's Health is kept as long as its snapshot", () => {
  let atMs = 1000;
  const kept = createFirstHealth(() => atMs);
  const health = (activeHosts: number) => ({
    quarantineActive: false,
    activeHosts,
    degradedSources: [],
    escalatedEffects: 0,
  });
  for (let i = 1; i <= 500; i++) kept.remember(i, health(i));
  expect(kept.of(1)).toEqual(health(1));
  // A number used again stands for its own snapshot alone.
  kept.remember(2, undefined);
  expect(kept.of(2)).toBeUndefined();
  atMs += SNAPSHOT_LIFETIME_MS;
  kept.remember(501, health(501));
  expect(kept.of(1)).toBeUndefined();
  expect(kept.of(501)).toEqual(health(501));
});

test("a host's newest report is found by key among all it ever sent", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const hostId = "c".repeat(32);
  const report = (free: number) =>
    JSON.stringify({ payload: { availableSlots: free } });
  storeWork(hub, (db) => {
    const insert = db.prepare(`INSERT INTO observation
      (p,source,event_id,revision,binding,observed_ms,coverage,details)
      VALUES (?,'host-status',?,?,'boot',?,'complete',?)`);
    // The process with the greater key reported first and then ended.
    for (const [boot, from] of [
      ["f", 1000],
      ["a", 2000],
      ["d", 1500],
    ] as const)
      for (let i = 1; i <= 40; i++)
        insert.run(`host:${hostId}`, boot, i, from + i, report(from + i));
    // The hub's clock was set back before the last report of the last process.
    insert.run(`host:${hostId}`, "a", 41, 2035, report(7));
  });
  using stored = new Database(hub.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  const db = drizzle(stored);
  const plans: string[] = [];
  const queries: Queries = {
    run: db.run.bind(db),
    all<T>(query: SQL): T[] {
      plans.push(
        ...db
          .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
          .map(({ detail }) => detail),
      );
      return db.all<T>(query);
    },
  };
  const { hostCapacityFacts } = hostCapacityStorage(
    queries,
    async () => ({ ok: false, code: "recovery-paused" }),
    1,
    scratch.clock.now,
  );
  expect(hostCapacityFacts(hostId, 3000).sample).toEqual({
    report: { availableSlots: 7 } as never,
    seen: 2035,
    boot: "a",
  });
  expect(hostCapacityFacts("e".repeat(32), 3000).sample).toBeUndefined();
  expect(hostWord(queries, hostId, "work", 3000)).toEqual({ skipped: [] });
  const reads = plans.filter((line) =>
    /^(SEARCH|SCAN) (o|observation)\b/.test(line),
  );
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.filter((line) => /^SEARCH o\b/.test(line))).not.toEqual([]);
  for (const line of reads.filter((read) => /^(SEARCH|SCAN) o\b/.test(read)))
    expect(line).toContain("(p=? AND source=? AND event_id=? AND revision=?)");
});
