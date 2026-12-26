// Scope: a provisioned PostgreSQL store with an empty log, the same Hub on
// SQLite beside it, and what either of them keeps.
import * as storage from "../../packages/hub/src/storage/index.ts";
import { provisionPostgres } from "../../packages/hub/src/storage/postgres/connection.ts";
import { RECORDED_TABLES } from "../../packages/hub/src/storage/row-changes.ts";
import { byCodeUnit } from "../../plugin/shared/code-unit-order.ts";
import { instance } from "../design/hub-storage-fixture.ts";
import {
  initial,
  recoveryFixture,
} from "../design/hub-storage-recovery-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { NOW } from "./postgres-recovery-hub.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

export const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

/** A provisioned database, an empty log, and a SQLite file beside it with the
 * same partitions. */
export async function prepared() {
  const f = recoveryFixture();
  const database = await disposableDatabase(address ?? "", "storage", [], "C");
  const url = database.url.href;
  await provisionPostgres({ url, instance, timeoutMs: 5_000 });
  const heads = f.db.query("SELECT p,kind FROM partition_head").all() as {
    p: string;
    kind: string;
  }[];
  for (const { p, kind } of heads)
    await database.owner`INSERT INTO partition_head VALUES (${p},${kind},0,NULL,NULL) ON CONFLICT DO NOTHING`;
  // Its first six minutes are over, as in the SQLite file.
  await database.owner`UPDATE instance_root SET quarantine_until=1`;
  return {
    ...f,
    url,
    database,
    async [Symbol.asyncDispose]() {
      f[Symbol.dispose]();
      await database[Symbol.asyncDispose]();
    },
  };
}
export type Prepared = Awaited<ReturnType<typeof prepared>>;

export const openLite = async (
  f: Prepared,
  options: Partial<storage.HubRecoveryOptions> = {},
) => {
  const opened = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
    now: () => NOW,
    ...options,
  });
  if (!opened.ok) throw new HubFixtureError(opened.code);
  return opened.value;
};

/** What a Hub keeps in both engines, as text that can be compared. */
const rowsOf = async (
  names: readonly string[],
  all: (table: string) => readonly object[] | Promise<readonly object[]>,
) => {
  const found: Record<string, string[]> = {};
  for (const table of names)
    found[table] = (await all(table))
      .map((row) =>
        JSON.stringify(
          Object.entries(row)
            // The row's number is this engine's own.
            .filter(([name]) => name !== "rowid")
            .map(([name, value]) => [name, value === null ? null : `${value}`])
            .sort(([a], [b]) => (`${a}` < `${b}` ? -1 : 1)),
        ),
      )
      .sort(byCodeUnit);
  return found;
};
const TABLES = [...RECORDED_TABLES, "database_origin", "stream_delta"];
export const postgresRows = (f: Prepared, names: readonly string[] = TABLES) =>
  rowsOf(names, (table) => f.database.owner.unsafe(`SELECT * FROM ${table}`));
export const sqliteRows = (f: Prepared, names: readonly string[] = TABLES) =>
  rowsOf(
    names,
    (table) => f.db.query(`SELECT * FROM ${table}`).all() as object[],
  );

/** Give the rest of the program its turn, as a Hub does between requests. */
export const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

export const positionOf = (
  hub: Pick<storage.RecoveredHubStorage, "partitionHead">,
) => hub.partitionHead("directory")?.sequence;
