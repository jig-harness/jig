// Scope: a store of the Hub in a disposable PostgreSQL database.
import { provisionPostgres } from "../../packages/hub/src/storage/postgres/connection.ts";
import { order } from "../design/hub-storage-contract-cases.ts";
import { accepted, instance } from "../design/hub-storage-fixture.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

export const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

export async function postgres(timeoutMs = 5_000) {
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

/** The longest that a store of these tests keeps its thread waiting. Half of
 * it is for finding out what became of a lost answer. */
export const STANDSTILL = 2_000;

/** Give the rest of the program its turn, as a Hub does between requests. */
export const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

export const work = (id: string) => (tx: Parameters<typeof order>[0]) => {
  order(tx, id);
  return accepted;
};
