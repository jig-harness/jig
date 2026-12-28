// The Hub's store on PostgreSQL. Both engines run the same contract cases. The
// rest breaks the connection at each statement of a decision and asks what is
// known afterwards.
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { Worker } from "node:worker_threads";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sql } from "drizzle-orm/sql";
import {
  connect,
  gatedWriter,
  type Queries,
  readHead,
} from "../../packages/hub/src/storage/connection.ts";
import { directoryOperations } from "../../packages/hub/src/storage/directory.ts";
import { inventoryOperations } from "../../packages/hub/src/storage/inventory.ts";
import { readEndedWork } from "../../packages/hub/src/storage/measurement/host-metrics.ts";
import {
  openPostgresStorage,
  provisionPostgres,
} from "../../packages/hub/src/storage/postgres/connection.ts";
import {
  askedOneMoreRoundAt,
  askedRoundDeadlinesAfter,
  endStoppedRounds,
  newestAskedRound,
  oneMoreRoundId,
} from "../../packages/hub/src/storage/one-more-round.ts";
import { pullReadinessOperations } from "../../packages/hub/src/storage/pull-readiness.ts";
import { newestAttempt } from "../../packages/hub/src/storage/work-attempt.ts";
import { migratePostgresHub } from "../../packages/hub/src/storage/postgres/schema.ts";
import { awaitCount } from "../../packages/hub/src/storage/postgres/standstill.ts";
import {
  type ContractEngine,
  contractCases,
  order,
  orders,
} from "../design/hub-storage-contract-cases.ts";
import { accepted, fixture, instance } from "../design/hub-storage-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import { openWork, SECRETS, WIDGETS } from "./hub-work-fixture.ts";
import { endAttempts, seedWorkList } from "./hub-work-list-scale-fixture.ts";
import { type Break, cutProxy } from "./postgres-cut-proxy.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

async function postgres(timeoutMs = 5_000) {
  const database = await disposableDatabase(address ?? "", "storage", [], "C");
  const config = { url: database.url.href, instance, timeoutMs };
  await provisionPostgres(config);
  await database.owner`INSERT INTO partition_head VALUES ('host:runner','host',0,NULL,NULL)`;
  return {
    database,
    config,
    [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
  };
}

for (const [name, run] of Object.entries(contractCases)) {
  test(`SQLite: ${name}`, async () => {
    using f = fixture();
    const engine: ContractEngine = {
      async open() {
        const { sqlite } = connect(f.config);
        sqlite.exec("PRAGMA busy_timeout=0");
        const db = drizzle(sqlite);
        const mutate = gatedWriter(db);
        return {
          ...directoryOperations(db, mutate),
          db,
          mutate,
          partitionHead: (partition) => readHead(db, partition),
          [Symbol.dispose]: () => sqlite.close(),
        };
      },
    };
    await run(engine);
  });
  test.skipIf(!address)(
    `PostgreSQL: ${name}`,
    async () => {
      await using store = await postgres();
      await run({ open: () => openPostgresStorage(store.config) });
    },
    60_000,
  );
}

/** The longest that a store of these tests keeps its thread waiting. Half of
 * it is for finding out what became of a lost answer. */
const STANDSTILL = 2_000;

/** Give the rest of the program its turn, as a Hub does between requests. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

const breaks = [
  "request-lost",
  "answer-lost",
  "closed-before",
  "closed-after",
] as const;
/** The statements of a decision, in their order. The last one ends with the
 * zero byte of its message, because `BEGIN` says `COMMITTED`. */
const steps = [
  "BEGIN",
  "recovery_position",
  "FOR UPDATE",
  "INSERT INTO work_order",
  "UPDATE partition_head",
  "pg_current_xact_id",
  "COMMIT\0",
] as const;

const work = (id: string) => (tx: Parameters<typeof order>[0]) => {
  order(tx, id);
  return accepted;
};

for (const at of steps)
  test.skipIf(!address)(
    `a connection that breaks at ${at.replace("\0", "")} leaves a decision that is wholly there or wholly gone`,
    async () => {
      await using store = await postgres();
      await using proxy = await cutProxy(store.database.url);
      const expected: string[] = [];
      for (const how of breaks) {
        // A session names a statement that it sent before, so each break meets
        // a new one.
        using hub = await openPostgresStorage({
          ...store.config,
          url: proxy.url.href,
          timeoutMs: STANDSTILL,
        });
        await proxy.breakAt({ at, how } satisfies Break);
        const landed =
          at === "COMMIT\0" &&
          (how === "answer-lost" || how === "closed-after");
        const decide = () => hub.mutate("work", [], work(how));
        if (landed) {
          expect(decide(), how).toEqual(accepted);
          expected.push(how);
        } else if (how === "request-lost" || how === "answer-lost")
          // No answer in time, and the lost session left nothing.
          expect(decide(), how).toEqual({
            ok: false,
            code: "busy",
            postgresCode: "deadline",
          });
        else
          expect(decide, how).toThrow(
            expect.objectContaining({ code: "storage-error" }),
          );
        expect(await proxy.broken(), how).toBe(true);
        await turn();
        // The next decision needs the locks that the lost session held.
        expect(orders(hub.db), how).toEqual(expected.toSorted());
        expect(hub.partitionHead("work")?.sequence).toBe(expected.length);
        const after = `then ${how}`;
        expect(hub.mutate("work", [], work(after)), after).toEqual(accepted);
        expected.push(after);
        // The lost session left no transaction open.
        const [sessions] = await store.database
          .owner`SELECT count(*) AS n FROM pg_stat_activity WHERE datname=current_database() AND state LIKE 'idle in transaction%'`;
        expect(Number(sessions.n)).toBe(0);
      }
    },
    60_000,
  );

test.skipIf(!address)(
  "a store that cannot learn what became of a decision decides and reads nothing more",
  async () => {
    await using store = await postgres();
    for (const [at, landed] of [
      ["INSERT INTO work_order", false],
      ["COMMIT\0", true],
    ] as const) {
      await using proxy = await cutProxy(store.database.url);
      using hub = await openPostgresStorage({
        ...store.config,
        url: proxy.url.href,
        timeoutMs: STANDSTILL,
      });
      await proxy.breakAt({ at, how: "answer-lost", alone: true });
      const paused = { ok: false, code: "recovery-paused" } as const;
      expect(hub.mutate("work", [], work("first"))).toEqual(paused);
      expect(await proxy.broken()).toBe(true);
      await proxy.breakAt({ at: "nothing any more", how: "request-lost" });
      expect(hub.mutate("work", [], work("later"))).toEqual(paused);
      expect(() => orders(hub.db)).toThrow("paused");
      // A Hub that starts again finds the one answer.
      using again = await openPostgresStorage(store.config);
      expect(orders(again.db)).toEqual(landed ? ["first"] : []);
    }
  },
  60_000,
);

for (const at of ["pg_terminate_backend", "pg_xact_status"])
  test.skipIf(!address)(
    `a store pauses when finding out breaks as well, at ${at}`,
    async () => {
      await using store = await postgres();
      await using proxy = await cutProxy(store.database.url);
      const landed: string[] = [];
      for (const how of breaks) {
        using hub = await openPostgresStorage({
          ...store.config,
          url: proxy.url.href,
          timeoutMs: STANDSTILL,
        });
        await proxy.breakAt({
          at: "COMMIT\0",
          how: "answer-lost",
          and: { at, how },
        });
        const paused = { ok: false, code: "recovery-paused" } as const;
        const from = performance.now();
        expect(hub.mutate("work", [], work(how)), how).toEqual(paused);
        expect(performance.now() - from, how).toBeLessThan(STANDSTILL + 300);
        landed.push(how);
        expect(await proxy.broken(), how).toBe(true);
        expect(hub.mutate("work", [], work("later")), how).toEqual(paused);
        expect(() => orders(hub.db), how).toThrow("paused");
        using again = await openPostgresStorage(store.config);
        expect(orders(again.db), how).toEqual(landed.toSorted());
      }
    },
    60_000,
  );

test.skipIf(!address)(
  "a decision that outlives an unanswered statement is refused as one that waited too long",
  async () => {
    await using store = await postgres();
    await using proxy = await cutProxy(store.database.url);
    // Long enough for the statements before that one, also on a busy machine.
    using hub = await openPostgresStorage({
      ...store.config,
      url: proxy.url.href,
      timeoutMs: 5 * STANDSTILL,
    });
    await proxy.breakAt({ at: "AS unanswered", how: "answer-lost" });
    await turn();
    // As a gathered decision does: one part fails, and the others go on.
    expect(
      hub.mutate("work", [], (tx) => {
        order(tx, "slow");
        tx.run("SAVEPOINT part");
        expect(() => tx.all("SELECT 1 AS unanswered")).toThrow(
          "no answer within",
        );
        tx.run("ROLLBACK TO part");
        return accepted;
      }),
    ).toEqual({ ok: false, code: "busy", postgresCode: "deadline" });
    expect(await proxy.broken()).toBe(true);
    await turn();
    expect(orders(hub.db)).toEqual([]);
    expect(hub.mutate("work", [], work("next"))).toEqual(accepted);
  },
  60_000,
);

test.skipIf(!address)(
  "many statements together keep the Hub waiting no longer than one may",
  async () => {
    await using store = await postgres(STANDSTILL);
    using hub = await openPostgresStorage(store.config);
    const many = (db: Pick<typeof hub.db, "all">) => {
      for (let n = 0; n < 100; n++) db.all("SELECT pg_sleep(0.05)");
    };
    const waited = (run: () => void) => {
      const from = performance.now();
      run();
      return performance.now() - from;
    };
    await turn();
    expect(
      waited(() =>
        expect(() => many(hub.db)).toThrow(/no time left|no answer within/),
      ),
    ).toBeLessThan(STANDSTILL);
    // The rest of the Hub had its turn, so the next request may wait again.
    await turn();
    expect(orders(hub.db)).toEqual([]);
    await turn();
    // Refused between two statements, or lost in the middle of one.
    expect(
      waited(() =>
        expect(
          hub.mutate("work", [], (tx) => {
            order(tx, "slow");
            many(tx);
            return accepted;
          }),
        ).toMatchObject({ ok: false, code: "busy" }),
      ),
    ).toBeLessThan(STANDSTILL);
    await turn();
    expect(orders(hub.db)).toEqual([]);
    expect(hub.partitionHead("work")?.sequence).toBe(0);
    expect(hub.mutate("work", [], work("quick"))).toEqual(accepted);
  },
  60_000,
);

test("being woken for the last answer doesn't end the wait for the next one", async () => {
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(
    `const { workerData: flag } = require("node:worker_threads");
    const pause = (ms) =>
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    while (!Atomics.notify(flag, 0)) pause(1);
    pause(50);
    Atomics.add(flag, 0, 1);
    Atomics.notify(flag, 0);`,
    { eval: true, workerData: flag },
  );
  try {
    awaitCount(flag, 0, 20_000);
    expect(Atomics.load(flag, 0)).toBe(1);
    // Nobody counts on from here, so this wait ends at its limit.
    const from = performance.now();
    awaitCount(flag, 1, 100);
    expect(performance.now() - from).toBeGreaterThanOrEqual(99);
  } finally {
    await worker.terminate();
  }
});

test.skipIf(!address)(
  "a Hub that itself stood still in a decision undoes it and goes on",
  async () => {
    await using store = await postgres(STANDSTILL);
    using hub = await openPostgresStorage(store.config);
    await turn();
    const clock = spyOn(performance, "now");
    let now = 0;
    try {
      expect(
        hub.mutate("work", [], (tx) => {
          // The machine sleeps while the answer is there already.
          clock.mockImplementation(() => (now += 10 * STANDSTILL));
          order(tx, "asleep");
          order(tx, "awake");
          return accepted;
        }),
      ).toMatchObject({ ok: false, code: "busy" });
    } finally {
      clock.mockRestore();
    }
    await turn();
    expect(hub.mutate("work", [], work("next"))).toEqual(accepted);
    expect(orders(hub.db)).toEqual(["next"]);
  },
  60_000,
);

test.skipIf(!address)(
  "a decision is on the server's disk before the Hub hears of it, whatever the server's default",
  async () => {
    await using store = await postgres();
    const [{ name }] = await store.database
      .owner`SELECT current_database() AS name`;
    await store.database.owner.unsafe(
      `ALTER DATABASE ${name} SET synchronous_commit = off`,
    );
    using hub = await openPostgresStorage(store.config);
    expect(
      hub.db.all("SELECT current_setting('synchronous_commit') AS value"),
    ).toEqual([{ value: "on" }]);
  },
  60_000,
);

test.skipIf(!address)(
  "opening and provisioning give up a wait that is ended",
  async () => {
    await using store = await postgres();
    const holder = await store.database.owner.reserve();
    await holder
      .unsafe("BEGIN; LOCK TABLE instance_root IN ACCESS EXCLUSIVE MODE")
      .simple();
    try {
      for (const open of [openPostgresStorage, provisionPostgres])
        expect(
          await Promise.race([
            open(store.config, AbortSignal.timeout(500)).then(
              () => "opened",
              ({ name }) => name,
            ),
            Bun.sleep(10_000).then(() => "still waiting"),
          ]),
        ).toBe("TimeoutError");
    } finally {
      await holder.unsafe("ROLLBACK").simple();
      holder.release();
    }
    using hub = await openPostgresStorage(store.config);
    expect(orders(hub.db)).toEqual([]);
  },
  60_000,
);

test.skipIf(!address)(
  "a read that loses the session inside a decision leaves nothing of the decision",
  async () => {
    await using store = await postgres();
    await using proxy = await cutProxy(store.database.url);
    using hub = await openPostgresStorage({
      ...store.config,
      url: proxy.url.href,
      timeoutMs: STANDSTILL,
    });
    await proxy.breakAt({ at: "AS broken", how: "closed-before" });
    expect(() =>
      hub.mutate("work", [], (tx) => {
        order(tx, "before");
        expect(() => hub.db.all("SELECT 1 AS broken")).toThrow();
        order(tx, "after");
        return accepted;
      }),
    ).toThrow(expect.objectContaining({ code: "storage-error" }));
    await turn();
    expect(orders(hub.db)).toEqual([]);
    expect(hub.mutate("work", [], work("next"))).toEqual(accepted);
    expect(orders(hub.db)).toEqual(["next"]);
  },
  60_000,
);

test.skipIf(!address)(
  "a decision inside another is refused, and nothing of either is stored",
  async () => {
    await using store = await postgres();
    using hub = await openPostgresStorage(store.config);
    expect(() =>
      hub.mutate("work", [], (tx) => {
        order(tx, "outer");
        hub.mutate("directory", [], work("inner"));
        return accepted;
      }),
    ).toThrow(expect.objectContaining({ code: "storage-error" }));
    expect(orders(hub.db)).toEqual([]);
    expect(hub.mutate("work", [], work("next"))).toEqual(accepted);
  },
  60_000,
);

test.skipIf(!address)(
  "a lost session is ended also when the server's time zone has changed",
  async () => {
    await using store = await postgres();
    await using proxy = await cutProxy(store.database.url);
    using hub = await openPostgresStorage({
      ...store.config,
      url: proxy.url.href,
      timeoutMs: STANDSTILL,
    });
    const [{ name }] = await store.database
      .owner`SELECT current_database() AS name`;
    await store.database.owner.unsafe(
      `ALTER DATABASE ${name} SET timezone = 'Asia/Tokyo'`,
    );
    await proxy.breakAt({ at: "UPDATE partition_head", how: "answer-lost" });
    expect(hub.mutate("work", [], work("lost"))).toMatchObject({
      ok: false,
      code: "busy",
    });
    const [sessions] = await store.database
      .owner`SELECT count(*) AS n FROM pg_stat_activity WHERE datname=current_database() AND state LIKE 'idle in transaction%'`;
    expect(Number(sessions.n)).toBe(0);
  },
  60_000,
);

test("a deadline that isn't one is refused before a connection is opened", async () => {
  for (const timeoutMs of [
    Number.POSITIVE_INFINITY,
    Number.NaN,
    0,
    99,
    -1,
    1.5,
  ])
    for (const open of [openPostgresStorage, provisionPostgres])
      expect(
        await open({
          url: "postgres://nobody@127.0.0.1:1/none",
          instance,
          timeoutMs,
        }).then(() => "opened", String),
      ).toMatch(/invalid PostgreSQL deadline/);
});

test.skipIf(!address)(
  "a statement that failed can't be committed around",
  async () => {
    await using store = await postgres();
    using hub = await openPostgresStorage(store.config);
    expect(() =>
      hub.mutate("work", [], (tx) => {
        order(tx, "a");
        expect(() => order(tx, "a")).toThrow();
        return accepted;
      }),
    ).toThrow(expect.objectContaining({ code: "storage-error" }));
    expect(orders(hub.db)).toEqual([]);
    expect(hub.partitionHead("work")?.sequence).toBe(0);
  },
  60_000,
);

test.skipIf(!address)(
  "a store of another instance, or with a number the Hub can't hold, is refused",
  async () => {
    await using store = await postgres();
    const other = {
      ...store.config,
      instance: { ...instance, instanceId: "other" },
    };
    for (const open of [openPostgresStorage, provisionPostgres])
      expect(await open(other).then(() => "opened", String)).toMatch(
        /identity mismatch/,
      );
    await provisionPostgres(store.config);
    await store.database
      .owner`INSERT INTO partition_head VALUES ('host:other','tracker',0,NULL,NULL)`;
    expect(
      await openPostgresStorage(store.config).then(() => "opened", String),
    ).toMatch(/invalid tracker partition identity/);
    await store.database.owner`DELETE FROM partition_head WHERE p='host:other'`;
    // Its own Hub, an earlier release, must still open what was refused here.
    await using older = await disposableDatabase(
      address ?? "",
      "storage",
      [],
      "C",
    );
    await migratePostgresHub(older.owner, { target: 5 });
    await older.owner`INSERT INTO instance_root VALUES (1,'other',1,'d',0)`;
    expect(
      await provisionPostgres({
        ...store.config,
        url: older.url.href,
      }).then(() => "opened", String),
    ).toMatch(/identity mismatch/);
    expect([
      ...(await older.owner`SELECT version::int AS version FROM hub_schema`),
    ]).toEqual([{ version: 5 }]);
    await store.database
      .owner`UPDATE partition_head SET applied_seq=9007199254740992 WHERE p='work'`;
    expect(
      await openPostgresStorage(store.config).then(() => "opened", String),
    ).toMatch(/invalid Hub integer: partition_head/);
  },
  60_000,
);

test.skipIf(!address)(
  "PostgreSQL reads what the tries of a follow-up wrote as SQLite does",
  async () => {
    using f = fixture();
    const { sqlite } = connect(f.config);
    using _closed = { [Symbol.dispose]: () => sqlite.close() };
    await using store = await postgres();
    using pg = await openPostgresStorage(store.config);
    const url = (number: number) => `https://github.com/a/b/issues/${number}`;
    const tries = [
      ["runner", { followupWrites: `Filed ${url(1)}\nCommented ${url(2)}` }],
      ["another", { followupWrites: `Filed ${url(3)}` }],
      ["runner", null],
      ["runner", { followupWrites: `Commented ${url(2)}\nClosed ${url(4)}` }],
      ["runner", { version: 1 }],
    ] as const;
    const read = (mutate: typeof pg.mutate, db: Queries) => {
      mutate("work", [], (tx) => {
        order(tx, "pull");
        for (const [at, [host, proposal]] of tries.entries())
          tx.run(sql`INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,proposal,terminal,granted_ms)
            VALUES ('work','pull',${at + 1},${host},'boot',1,${`lease-${at}`},1,${proposal && JSON.stringify(proposal)},'failed',1)`);
        return accepted;
      });
      return newestAttempt(db, "pull", 1)?.attempt.followupWrites;
    };
    const lite = drizzle(sqlite);
    const want = read(gatedWriter(lite), lite);
    expect(want).toEqual([
      { what: "Filed", url: url(1) },
      { what: "Commented", url: url(2) },
      { what: "Closed", url: url(4) },
    ]);
    expect(read(pg.mutate, pg.db)).toEqual(want);
  },
  60_000,
);

test.skipIf(!address)(
  "PostgreSQL finds the pull requests that wait for a first full read as SQLite does",
  async () => {
    using f = fixture();
    const { sqlite } = connect(f.config);
    using _closed = { [Symbol.dispose]: () => sqlite.close() };
    await using store = await postgres();
    using pg = await openPostgresStorage(store.config);
    const p = 'repo:["github.com","1"]';
    const pull = (number: number) => `["pull",${number}]`;
    const read = (mutate: typeof pg.mutate, db: Queries) => {
      mutate("work", [], (tx) => {
        tx.run(
          sql`INSERT INTO partition_head VALUES (${p},'repo',0,NULL,NULL)`,
        );
        for (const [number, state] of [
          [1, "open"],
          [2, "open"],
          [3, "open"],
          [4, "closed"],
        ] as const)
          tx.run(sql`INSERT INTO source_item(p,item,source_kind,source_state,repo,pr_number,family_revision,evidence_rev,presence,author)
            VALUES (${p},${pull(number)},'pull',${state},'1',${number},'{}',1,'{}','robot')`);
        // The Hub opened 9 itself and has no row of it. 2 was tried and
        // read in part, 3 was read in full before a read in part.
        order(tx, "opening");
        tx.run(sql`INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,granted_ms)
          VALUES ('work','opening',1,'runner','boot',1,'lease',1,1)`);
        tx.run(sql`INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
          VALUES ('work','r','opening',1,${"a".repeat(32)},'forge.write','{"action":"pr-open","repo":"A/b"}','d',1,
            'confirmed-applied','{"appliedProof":{"forgeRecordId":"9"}}',500)`);
        const lacking = '{"verdict":{"reasons":["evidence","draft"]}}';
        for (const [revision, family, number, atMs, body] of [
          [1, "readiness-attempt", 2, 300, "{}"],
          [2, "readiness-attempt", 2, 400, "{}"],
          [3, "pull-readiness", 3, 200, '{"verdict":{"reasons":["draft"]}}'],
          [4, "pull-readiness", 3, 250, lacking],
          [5, "pull-readiness", 2, 450, lacking],
        ] as const)
          tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
            VALUES (${p},${family},${pull(number)},${revision},${pull(number)},${atMs},${body})`);
        // Every delivery to 2 was read. One to 9 was not.
        for (const [number, watermark, delta] of [
          [2, 1, "{}"],
          [2, 2, '{"trust":"trusted"}'],
          [2, 3, '{"kind":"mergeability"}'],
          [9, 1, "{}"],
          [9, 2, '{"kind":"mergeability"}'],
        ] as const) {
          tx.run(sql`INSERT INTO source_fence(p,target,latest) VALUES (${p},${pull(number)},${watermark})
            ON CONFLICT(p,target) DO UPDATE SET latest=excluded.latest`);
          tx.run(
            sql`INSERT INTO invalidation(p,target,watermark,delta) VALUES (${p},${pull(number)},${watermark},${delta})`,
          );
        }
        return accepted;
      });
      return pullReadinessOperations(db)
        .firstPullReads(p, "a/b", 1_000, ["robot"])
        .map(({ target, sinceMs, delivered }) => [target, sinceMs, delivered])
        .sort();
    };
    const lite = drizzle(sqlite);
    const want = read(gatedWriter(lite), lite);
    expect(want).toEqual([
      [pull(1), 1_000, false],
      [pull(2), 300, false],
      [pull(9), 500, true],
    ]);
    expect(read(pg.mutate, pg.db)).toEqual(want);
  },
  60_000,
);

test.skipIf(!address)(
  "PostgreSQL goes on with an interrupted inventory scan as SQLite does",
  async () => {
    using f = fixture();
    const { sqlite } = connect(f.config);
    using _closed = { [Symbol.dispose]: () => sqlite.close() };
    await using store = await postgres();
    using pg = await openPostgresStorage(store.config);
    const partition = 'repo:["github.com","1"]';
    const scope = { kind: "pulls" } as const;
    const goOn = (mutate: typeof pg.mutate, db: Queries) => {
      mutate("work", [], (tx) => {
        tx.run(
          sql`INSERT INTO partition_head VALUES (${partition},'repo',0,NULL,NULL)`,
        );
        return accepted;
      });
      const scans = inventoryOperations(db, mutate);
      const start = { partition, scope, grantRevision: 1, nowMs: 1_000 };
      const told: unknown[] = [];
      const look = () =>
        told.push(scans.unfinishedInventoryScan(partition, scope, 2_000));
      const scan = { partition, scanBoundaryId: "first", nowMs: 1_500 };
      told.push(
        scans.startInventoryScan({ ...start, scanBoundaryId: "repair" }),
        scans.startInventoryScan({ ...start, ...scan, resumable: true }),
      );
      look();
      const page = { grantRevision: 1, pageSeq: 1, presentIds: ["7"] };
      told.push(
        scans.recordInventoryPage({
          ...scan,
          ...page,
          complete: false,
          next: 'cursor "2"',
        }),
      );
      look();
      told.push(
        scans.renewInventoryScan({ ...scan, renewedBoundaryId: "second" }),
      );
      look();
      const second = { ...scan, scanBoundaryId: "second" };
      const rest = { step: "open", cursor: "open-2", after: "7" } as const;
      told.push(scans.recordInventoryRest({ ...second, rest }));
      look();
      told.push(
        scans.recordInventoryRest({ ...second, rest: null, done: true }),
      );
      look();
      return told;
    };
    const lite = drizzle(sqlite);
    const want = goOn(gatedWriter(lite), lite);
    expect(want).toMatchObject([
      accepted,
      accepted,
      { scan: { scanBoundaryId: "first" }, next: null },
      accepted,
      { scan: { scanBoundaryId: "first" }, next: 'cursor "2"' },
      accepted,
      { scan: { scanBoundaryId: "second", pagesReceived: 1 } },
      accepted,
      { rest: { step: "open", cursor: "open-2", after: "7" } },
      accepted,
      undefined,
    ]);
    expect(goOn(pg.mutate, pg.db)).toEqual(want);
  },
  60_000,
);

/** The rows that a machine's day is read from, as SQLite holds them. */
const DAY_ROWS = {
  access_revision: "1",
  partition_head: "kind='repo'",
  source_item: "evidence_rev BETWEEN 4848 AND 4851",
  offer: "1",
  observation: "1",
} as const;

test.skipIf(!address)(
  "PostgreSQL reads a machine's day as SQLite does",
  async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    seedWorkList(hub);
    const machine = "e".repeat(32);
    // 4848 and 4849 belong to the first repository, 4850 and 4851 to the other.
    endAttempts(hub, machine, scratch.clock.now(), 4848, 4851, 2);
    await hub.admin.allowViewer({
      ...terms,
      repositories: [WIDGETS.repoId, SECRETS.repoId],
      capabilities: ["work.read", "health.read"],
      fleetScope: "all",
    });
    await using store = await postgres();
    using lite = new Database(hub.config.databasePath, { safeIntegers: true });
    // The fixture's offers stand without their work orders, as SQLite lets
    // them; the copy keeps them so.
    await store.database.owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role=replica`;
      for (const [table, where] of Object.entries(DAY_ROWS)) {
        const rows = lite
          .query<Record<string, unknown>, []>(
            `SELECT * FROM ${table} WHERE ${where}`,
          )
          .all();
        if (!rows[0]) continue;
        const columns = Object.keys(rows[0]).join(",");
        const body = JSON.stringify(rows, (_key, value) =>
          typeof value === "bigint" ? String(value) : value,
        );
        await tx.unsafe(
          `INSERT INTO ${table} (${columns}) SELECT ${columns}
          FROM json_populate_recordset(NULL::${table},$1::text::json) ON CONFLICT DO NOTHING`,
          [body],
        );
      }
    });
    using pg = await openPostgresStorage(store.config);
    const grant = lite
      .query<{ subject: string; grant_rev: bigint }, []>(
        "SELECT subject,grant_rev FROM access_revision WHERE p='work'",
      )
      .get();
    for (const repositories of [[WIDGETS, SECRETS], [WIDGETS]])
      for (const outcome of ["failed", "completed", "aborted"] as const) {
        const reader = {
          subject: grant?.subject ?? "",
          grantRevision: Number(grant?.grant_rev),
          repositories,
        };
        const day = (tx: Queries) =>
          readEndedWork(tx, reader, machine, outcome, scratch.clock.now());
        const want = day(drizzle(lite));
        expect(want).toMatchObject({ ok: true });
        expect("attempts" in want && want.attempts.size).toBe(
          outcome === "aborted" ? 0 : 2 * repositories.length,
        );
        expect(day(pg.db), `${outcome} ${repositories.length}`).toEqual(want);
      }
  },
  60_000,
);

test.skipIf(!address)(
  "PostgreSQL reads a request for one more round as SQLite does",
  async () => {
    const ref = { partition: "repo:github.com:1001", item: "pull:7" };
    const work = "pull:github.com:1001:7";
    const head = "a".repeat(40);
    const round = oneMoreRoundId(work, head, 5);
    const askedAtMs = 1_800_000_000_000;
    const HOUR = 3_600_000;
    const control = (
      tx: Queries,
      id: string,
      action: string,
      target: string,
      body: object,
    ) =>
      tx.run(sql`INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments,disposition)
        VALUES ('work',${id},${target},${action},'person',1,${JSON.stringify(body)},NULL)`);
    /** A read of the pull request, from which the schema keeps its heads. */
    const change = (tx: Queries, atMs: number, seen: string, state = "open") =>
      tx.run(sql`INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
        VALUES (${ref.partition},'forge',${`read-${atMs}`},${atMs},${ref.item},${atMs},'complete',
          ${JSON.stringify({ trust: "trusted", observation: { headSha: seen, state } })})`);
    const asked = (tx: Queries) =>
      askedOneMoreRoundAt(
        tx,
        ref,
        work,
        head,
        [oneMoreRoundId(work, head, 6), round],
        askedAtMs + HOUR,
      );
    /** Every step of a request's life, as this engine reads it. */
    const life = (tx: Queries) => {
      const target = JSON.stringify([ref.partition, ref.item]);
      tx.run(sql`INSERT INTO work_order (p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
        VALUES ('work',${work},${target},1,1,1,'{}')`);
      tx.run(
        sql`INSERT INTO partition_head VALUES (${ref.partition},'repo',0,NULL,NULL)`,
      );
      change(tx, askedAtMs - 2, "b".repeat(40));
      change(tx, askedAtMs - 1, head);
      const seen: unknown[] = [asked(tx)];
      for (const [id, named, atMs] of [
        ["r1", round, askedAtMs],
        ["r2", "retry:other", askedAtMs + 1],
      ] as const)
        control(tx, id, "retry", work, {
          args: { expectedInboxId: named },
          attempt: 5,
          recordedAtMs: atMs,
        });
      seen.push(
        asked(tx),
        tx.all(askedRoundDeadlinesAfter(askedAtMs, HOUR)),
        tx.all(askedRoundDeadlinesAfter(askedAtMs + HOUR, HOUR)),
        newestAskedRound(tx, work, askedAtMs - 1)?.atMs,
        newestAskedRound(tx, work, askedAtMs),
      );
      for (const [atMs, shown, state] of [
        [askedAtMs, "c".repeat(40), "open"],
        [askedAtMs + 1, head, "closed"],
      ] as const) {
        change(tx, atMs, shown, state);
        seen.push(asked(tx));
        tx.run(sql`DELETE FROM observation WHERE observed_ms>=${askedAtMs}`);
      }
      endStoppedRounds(tx);
      seen.push(asked(tx));
      control(tx, "r3", "stop", target, {});
      endStoppedRounds(tx);
      seen.push(asked(tx));
      // Only a round that surely started has ended its request before the stop.
      for (const [index, end] of [
        null,
        "released:host-shutdown",
        "released:completed",
        "failed",
      ].entries()) {
        tx.run(sql`DELETE FROM attempt`);
        tx.run(sql`INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,terminal,granted_ms)
          VALUES ('work',${work},6,'host','boot',1,'lease',2,${end},1)`);
        control(tx, `again-${index}`, "retry", work, {
          args: { expectedInboxId: round },
          attempt: 5,
          recordedAtMs: askedAtMs,
        });
        endStoppedRounds(tx);
        seen.push(asked(tx));
        tx.run(
          sql`DELETE FROM control_request WHERE request_id=${`again-${index}`}`,
        );
      }
      return seen;
    };
    using f = fixture();
    const { sqlite } = connect(f.config);
    const lite = drizzle(sqlite);
    const want = life(lite);
    sqlite.close();
    expect(want).toEqual([
      undefined,
      askedAtMs,
      [expect.objectContaining({ partition: ref.partition, item: ref.item })],
      [],
      askedAtMs,
      undefined,
      undefined,
      undefined,
      askedAtMs,
      undefined,
      undefined,
      undefined,
      askedAtMs,
      askedAtMs,
    ]);
    await using store = await postgres();
    using pg = await openPostgresStorage(store.config);
    pg.db.run(sql`BEGIN`);
    expect(life(pg.db)).toEqual(want);
    pg.db.run(sql`ROLLBACK`);
  },
  60_000,
);
