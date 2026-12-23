// The Hub's store on PostgreSQL. Both engines run the same contract cases. The
// rest breaks the connection at each statement of a decision and asks what is
// known afterwards.
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  connect,
  gatedWriter,
  readHead,
} from "../../packages/hub/src/storage/connection.ts";
import { directoryOperations } from "../../packages/hub/src/storage/directory.ts";
import {
  openPostgresStorage,
  provisionPostgres,
} from "../../packages/hub/src/storage/postgres/connection.ts";
import {
  type ContractEngine,
  contractCases,
  order,
  orders,
} from "../design/hub-storage-contract-cases.ts";
import { accepted, fixture, instance } from "../design/hub-storage-fixture.ts";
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
          timeoutMs: 400,
        });
        await proxy.breakAt({ at, how } satisfies Break);
        const landed =
          at === "COMMIT\0" &&
          (how === "answer-lost" || how === "closed-after");
        const decide = () => hub.mutate("work", [], work(how));
        if (landed) {
          expect(decide(), how).toEqual(accepted);
          expected.push(how);
        } else
          expect(decide, how).toThrow(
            expect.objectContaining({ code: "storage-error" }),
          );
        expect(await proxy.broken(), how).toBe(true);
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
        timeoutMs: 400,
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
      .owner`UPDATE partition_head SET applied_seq=9007199254740992 WHERE p='work'`;
    expect(
      await openPostgresStorage(store.config).then(() => "opened", String),
    ).toMatch(/invalid Hub integer: partition_head/);
  },
  60_000,
);
