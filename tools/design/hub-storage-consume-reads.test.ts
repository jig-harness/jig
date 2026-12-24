import type { SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQL } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { effectOperations } from "../../packages/hub/src/storage/effects.ts";
import { databaseAt, onPostgres } from "./hub-storage-fixture.ts";
import {
  initial,
  open,
  recoveryFixture,
  reserveLaunch,
} from "./hub-storage-recovery-fixture.ts";

test.skipIf(onPostgres)(
  "consuming an effect looks up only matching receipts and prefers the caller's own",
  async () => {
    using f = recoveryFixture();
    using hub = await open(f);
    const consume = await reserveLaunch(hub);
    f.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500)
    INSERT INTO spent_admission
    SELECT 'OP-EFF-02','identity-'||i,'other-host','request-'||i,'invocation-'||i,'operation-'||i FROM n`);
    const spent = f.db.query(
      `INSERT INTO spent_admission VALUES ('OP-EFF-02',?,?,?,?,?)`,
    );
    spent.run(
      consume.reservationId,
      "other-host",
      "other-request",
      "f".repeat(32),
      "other-operation",
    );
    spent.run(
      "c".repeat(32),
      consume.hostId,
      consume.id,
      consume.invocationId,
      "own-operation",
    );

    using sqlite = databaseAt(f.config.databasePath, { safeIntegers: true });
    let visits = 0;
    sqlite.function("visit_receipt", () => {
      visits++;
      return 1;
    });
    const dialect = new SQLiteSyncDialect();
    const db = drizzle(sqlite);
    const queries = {
      all<Row>(query: SQL): Row[] {
        const { sql, params } = dialect.sqlToQuery(query);
        // Count visits even for receipts that the remaining predicates exclude.
        const tracked = sql.replaceAll(
          /FROM spent_admission\s+WHERE/g,
          "FROM spent_admission WHERE visit_receipt() AND",
        );
        return sqlite
          .query<Row, SQLQueryBindings[]>(tracked)
          .all(...(params as SQLQueryBindings[]));
      },
      run: db.run.bind(db),
    };
    const effects = effectOperations(
      async (_partition, _alsoLock, decide) => decide(queries, "test-consume"),
      queries,
      initial.instanceId,
      async () => expect.unreachable("collision cannot sign an admission"),
      () => 220,
    );
    expect(await effects.consumeEffect(consume)).toMatchObject({
      ok: false,
      code: "already-consumed",
    });
    expect(visits).toBe(3);

    visits = 0;
    const newInvocation = "e".repeat(32);
    expect(
      await effects.consumeEffect({
        ...consume,
        id: "fresh-request",
        invocationId: newInvocation,
      }),
    ).toMatchObject({ ok: false, code: "work-unavailable" });
    expect(visits).toBe(1);

    visits = 0;
    expect(
      await effects.consumeEffect({
        ...consume,
        id: "fresh-request",
        reservationId: "9".repeat(32),
        invocationId: newInvocation,
      }),
    ).toMatchObject({ ok: false, code: "lease-lost" });
    expect(visits).toBe(0);
  },
);
