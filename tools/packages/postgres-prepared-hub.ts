// Scope: one disposable PostgreSQL database and a SQLite file beside it, for
// tests that hold a Hub on one engine against a Hub on the other.
import {
  recoverHubStorage,
  type HubRecoveryOptions,
} from "../../packages/hub/src/storage/index.ts";
import { provisionPostgres } from "../../packages/hub/src/storage/postgres/connection.ts";
import { instance } from "../design/hub-storage-fixture.ts";
import {
  initial,
  recoveryFixture,
} from "../design/hub-storage-recovery-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { NOW } from "./postgres-recovery-hub.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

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
  options: Partial<HubRecoveryOptions> = {},
) => {
  const opened = await recoverHubStorage(f.config, {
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
