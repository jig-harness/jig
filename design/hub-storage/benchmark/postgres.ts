// PostgreSQL TEST adapter. It is NOT the production adapter: it exists so the
// real hub storage operations (packages/hub/src/storage) can run unchanged on
// a second engine. A worker thread owns the connection and the caller blocks
// on a shared flag, so the synchronous operations keep their contract.
import { readFileSync } from "node:fs";
import {
  MessageChannel,
  receiveMessageOnPort,
  Worker,
} from "node:worker_threads";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm/sql";
import {
  type Decision,
  type Mutate,
  type Queries,
  orderedPartitions,
  readHead,
  refuse,
} from "../../../packages/hub/src/storage/connection.ts";
import { sql } from "drizzle-orm/sql";

export type Row = Record<string, unknown>;

/** A statement against PostgreSQL timed out; the bridge is unusable after. */
class PostgresTimeout extends Error {
  override name = "PostgresTimeout";
}

/** The bridge cannot take another statement after a timeout or a close. */
class BridgeClosed extends Error {
  override name = "BridgeClosed";
}

/** The rollback failed as well; both errors are kept in the aggregate. */
class RollbackFailure extends AggregateError {
  override name = "RollbackFailure";
}

/** The hub schema the adapter builds has no SQLite trigger to strip. */
class SchemaShapeError extends Error {
  override name = "SchemaShapeError";
}

/** Statement timeout of the blocked caller; the server limit is lower. */
const clientTimeoutMs = 15_000;
const dialect = new PgDialect();

/** Rewrites the SQLite spelling used by the shared SQL into PostgreSQL. */
function dialectRewrite(text: string): string {
  return text
    .replaceAll("COLLATE BINARY", 'COLLATE "C"')
    .replace(
      "ELSE 0 END AS same_content",
      "ELSE false END::int AS same_content",
    )
    .replaceAll("json_object(", "json_build_object(")
    .replaceAll("json_group_array(", "json_agg(");
}

/** Shared SQL uses `?` placeholders; PostgreSQL numbers them. */
export function toPostgres(text: string): string {
  let n = 0;
  return dialectRewrite(text).replace(/\?/g, () => `$${++n}`);
}

export interface Bridge {
  exec(text: string, params?: unknown[]): Row[];
  close(): void;
}

function bigints(rows: Row[]): Row[] {
  for (const row of rows)
    for (const key in row) {
      const value = row[key];
      if (typeof value === "number" && Number.isInteger(value))
        row[key] = BigInt(value);
    }
  return rows;
}

export function openBridge(url: string): Bridge {
  const { port1, port2 } = new MessageChannel();
  const signal = new SharedArrayBuffer(4);
  const flag = new Int32Array(signal);
  const worker = new Worker(new URL("./postgres-worker.ts", import.meta.url), {
    workerData: { url, port: port2, signal },
    transferList: [port2],
  });
  // Why no statement can be sent any more: a timeout leaves a late reply that
  // must not answer the next statement, and a close ends the worker.
  let closed: string | undefined;
  return {
    exec(text, params = []) {
      if (closed !== undefined)
        throw new BridgeClosed(`PostgreSQL bridge is closed: ${closed}`);
      Atomics.store(flag, 0, 0);
      port1.postMessage({ text, params });
      if (Atomics.wait(flag, 0, 0, clientTimeoutMs) === "timed-out") {
        closed = `statement timed out: ${text.slice(0, 80)}`;
        // A late reply must not answer the next statement.
        void worker.terminate();
        throw new PostgresTimeout(
          `PostgreSQL statement timed out: ${text.slice(0, 80)}`,
        );
      }
      const message = receiveMessageOnPort(port1)?.message as {
        rows?: Row[];
        error?: { message: string; code?: string };
      };
      if (message.error)
        throw Object.assign(
          new Error(`${message.error.message} :: ${text.slice(0, 200)}`),
          { code: message.error.code },
        );
      return bigints(message.rows ?? []);
    },
    close: () => {
      closed ??= "closed";
      void worker.terminate();
    },
  };
}

/** The drizzle-shaped query handle the real operations expect. */
export function operationQueries(bridge: Bridge): Queries {
  const run = (query: SQL) => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    return bridge.exec(dialectRewrite(text), params);
  };
  return { all: run, run } as unknown as Queries;
}

/** Roll back after `cause`, keeping it when the rollback fails as well. */
export function undo(rollback: () => void, cause: unknown): never {
  try {
    rollback();
  } catch (failure) {
    throw new RollbackFailure(
      [cause, failure],
      `${String(cause)}; the rollback failed too: ${String(failure)}`,
    );
  }
  throw cause;
}

/** The real decisions inside one READ COMMITTED transaction. Partition heads
 * are locked in `orderedPartitions` order, like the SQLite writer's check. */
export function postgresMutate(bridge: Bridge, q: Queries): Mutate {
  return (partition, alsoLock, decide): Decision => {
    bridge.exec("BEGIN");
    try {
      let sequence = 0;
      for (const key of orderedPartitions([partition, ...alsoLock])) {
        q.all(sql`SELECT p FROM partition_head WHERE p=${key} FOR UPDATE`);
        const head = readHead(q, key);
        if (!head) {
          bridge.exec("ROLLBACK");
          return refuse("missing-partition");
        }
        if (key === partition) sequence = head.sequence;
      }
      const result = decide(q);
      if (!result.ok || !result.changed) {
        bridge.exec("ROLLBACK");
        return result;
      }
      q.run(
        sql`UPDATE partition_head SET applied_seq=${sequence + 1},op_id=${crypto.randomUUID()},entry_digest=NULL WHERE p=${partition}`,
      );
      bridge.exec("COMMIT");
      return result;
    } catch (error) {
      undo(() => bridge.exec("ROLLBACK"), error);
    }
  };
}

const migrations = "../../../packages/hub/src/storage/migrations/";
const shims = `
CREATE FUNCTION json_valid(t text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT t IS JSON $$;
CREATE FUNCTION json_extract(t text, path text) RETURNS text LANGUAGE sql IMMUTABLE
  AS $$ SELECT t::jsonb #>> string_to_array(substr(path,3),'.') $$;
CREATE FUNCTION json_remove(t text, path text) RETURNS jsonb LANGUAGE sql IMMUTABLE
  AS $$ SELECT t::jsonb #- string_to_array(substr(path,3),'.') $$;`;

/** The hub schema without its SQLite trigger, plus the JSON functions the
 * operations call. The trigger is asserted present so a schema change that
 * moves it cannot pass unnoticed. */
export function postgresSchema(): string {
  const ddl = ["0001_authority.sql", "0002_inventory.sql"]
    .map((name) =>
      readFileSync(new URL(migrations + name, import.meta.url), "utf8"),
    )
    .join("\n");
  const stripped = ddl.replace(/CREATE TRIGGER[\s\S]*?END;/, "");
  if (stripped === ddl)
    throw new SchemaShapeError("expected the SQLite trigger in the hub schema");
  return `${stripped}\n${shims}`;
}
