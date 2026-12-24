import { expect } from "bun:test";
import { sql } from "drizzle-orm/sql";
import type {
  Mutate,
  Queries,
} from "../../packages/hub/src/storage/connection.ts";
import type { directoryOperations } from "../../packages/hub/src/storage/directory.ts";
import { accepted, grant, unchanged } from "./hub-storage-fixture.ts";

/** One open connection to a store, on any engine. */
export type ContractStore = ReturnType<typeof directoryOperations> & {
  readonly db: Queries;
  readonly mutate: Mutate;
  partitionHead(partition: string): { sequence: number } | undefined;
  [Symbol.dispose](): void;
};

/** A provisioned store with the partitions `work`, `directory` and
 * `host:runner`, which several connections can open. */
export interface ContractEngine {
  open(): Promise<ContractStore>;
}

export const order = (tx: Queries, id: string) =>
  tx.run(
    sql`INSERT INTO work_order VALUES ('work',${id},'target',1,1,NULL,1,'{}')`,
  );
export const orders = (db: Queries) =>
  db
    .all<{ work_id: string }>(
      sql`SELECT work_id FROM work_order ORDER BY work_id COLLATE BINARY`,
    )
    .map((row) => row.work_id);

type Case = (engine: ContractEngine) => Promise<void>;

/** Every case holds for each engine that stores a Hub's own data. */
export const contractCases: Readonly<Record<string, Case>> = {
  async "a decision moves its partition once, and one that changes nothing leaves nothing"(
    engine,
  ) {
    using store = await engine.open();
    const sequence = () => store.partitionHead("work")?.sequence;
    const insert = (id: string) => (tx: Queries) => {
      order(tx, id);
      return accepted;
    };
    expect(store.mutate("work", ["directory"], insert("a"))).toEqual(accepted);
    expect([sequence(), orders(store.db)]).toEqual([1, ["a"]]);
    const refused = { ok: false, code: "work-held" } as const;
    for (const outcome of [unchanged, refused])
      expect(
        store.mutate("work", [], (tx) => {
          order(tx, "b");
          return outcome;
        }),
      ).toEqual(outcome);
    expect(() =>
      store.mutate("work", [], (tx) => {
        order(tx, "b");
        return JSON.parse("a defect in the decision");
      }),
    ).toThrow(expect.objectContaining({ code: "storage-error" }));
    // The same work twice breaks the table's key.
    expect(() => store.mutate("work", [], insert("a"))).toThrow(
      expect.objectContaining({ code: "storage-error" }),
    );
    expect(store.mutate("gone", [], insert("b"))).toEqual({
      ok: false,
      code: "missing-partition",
    });
    expect([sequence(), orders(store.db)]).toEqual([1, ["a"]]);
    expect(store.mutate("work", [], insert("b"))).toEqual(accepted);
    expect([sequence(), orders(store.db)]).toEqual([2, ["a", "b"]]);
  },

  async "a second writer is busy while the first decides, and then sees its decision"(
    engine,
  ) {
    using one = await engine.open();
    using two = await engine.open();
    const outcome = one.mutate("work", [], (tx) => {
      order(tx, "one");
      expect(two.mutate("work", [], () => accepted)).toMatchObject({
        ok: false,
        code: "busy",
      });
      expect(orders(two.db)).toEqual([]);
      return accepted;
    });
    expect(outcome).toEqual(accepted);
    const seen = two.mutate("work", [], (tx) => {
      expect(orders(tx)).toEqual(["one"]);
      order(tx, "two");
      return accepted;
    });
    expect(seen).toEqual(accepted);
    expect(orders(one.db)).toEqual(["one", "two"]);
    expect(one.partitionHead("work")?.sequence).toBe(2);
  },

  async "a grant is recorded, applied and confirmed once, also over a restart"(
    engine,
  ) {
    const propagation = {
      subject: grant.subject,
      revision: grant.revision,
      destination: "host:runner",
    };
    {
      using store = await engine.open();
      expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
      expect(store.recordDirectoryGrant(grant)).toEqual(unchanged);
      expect(store.applyDirectoryGrant(propagation)).toEqual(accepted);
    }
    using store = await engine.open();
    expect(store.recordDirectoryGrant(grant)).toEqual(unchanged);
    expect(store.applyDirectoryGrant(propagation)).toEqual(unchanged);
    expect(store.confirmDirectoryGrant(propagation, 110)).toEqual(accepted);
    expect(store.confirmDirectoryGrant(propagation, 110)).toEqual(unchanged);
    expect(
      store.recordDirectoryGrant({ ...grant, scopeDigest: "other" }),
    ).toMatchObject({ ok: false });
  },

  async "a grant that reaches the work ends the leases of an older one"(
    engine,
  ) {
    using store = await engine.open();
    expect(store.recordDirectoryGrant(grant)).toEqual(accepted);
    const { subject, revision } = grant;
    store.mutate("work", [], (tx) => {
      for (const [repo, rev, expires] of [
        ["ended", revision - 1, 50],
        ["open", revision - 1, Number.MAX_SAFE_INTEGER],
        ["same", revision, 50],
      ] as const)
        tx.run(
          sql`INSERT INTO owner_lease VALUES ('work',${repo},1,${repo},${subject},'boot',${rev},${expires},NULL)`,
        );
      return accepted;
    });
    expect(
      store.applyDirectoryGrant({ subject, revision, destination: "work" }),
    ).toEqual(accepted);
    expect(
      store.db.all(
        sql`SELECT repo,CASE WHEN released_ms IS NULL THEN 'held'
          WHEN released_ms<expires_ms THEN 'cut short' ELSE 'had ended' END AS state
          FROM owner_lease ORDER BY repo`,
      ),
    ).toEqual([
      { repo: "ended", state: "had ended" },
      { repo: "open", state: "cut short" },
      { repo: "same", state: "held" },
    ]);
  },

  async "values come back as they were written"(engine) {
    using store = await engine.open();
    const written = "é \u{1f600} ' \\ \u0001 $1 ?";
    store.mutate("work", [], (tx) => {
      tx.run(
        sql`INSERT INTO work_order VALUES ('work',${written},'target',${Number.MAX_SAFE_INTEGER},${0n},${null},1,'{}')`,
      );
      return accepted;
    });
    expect(
      store.db.all(
        sql`SELECT work_id,evidence_rev,evaluation,next_due FROM work_order WHERE work_id=${written}`,
      ),
    ).toEqual([
      {
        work_id: written,
        evidence_rev: BigInt(Number.MAX_SAFE_INTEGER),
        evaluation: 0n,
        next_due: null,
      },
    ]);
  },
};
