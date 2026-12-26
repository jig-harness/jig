// The Hub's store on PostgreSQL when its connection breaks at a statement of a
// decision, and what is known afterwards.
import { expect, test } from "bun:test";
import { openPostgresStorage } from "../../packages/hub/src/storage/postgres/connection.ts";
import { order, orders } from "../design/hub-storage-contract-cases.ts";
import { accepted } from "../design/hub-storage-fixture.ts";
import {
  address,
  postgres,
  STANDSTILL,
  turn,
  work,
} from "./hub-postgres-store-fixture.ts";
import { type Break, cutProxy } from "./postgres-cut-proxy.ts";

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
