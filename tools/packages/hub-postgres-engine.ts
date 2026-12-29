// Scope: PostgreSQL in the place of the SQLite file that the storage tests
// make for themselves. A Hub that such a test opens stands on it, and what the
// test itself reads and writes goes there as well. `hub-storage-fixture.ts`
// loads this when JIG_HUB_STORAGE_TEST_ENGINE is `postgres`. The databases go
// when the file's last test is over.
import type { Database } from "bun:sqlite";
import { afterAll, mock } from "bun:test";
import * as connection from "../../packages/hub/src/storage/connection.ts";
import {
  postgresEngine,
  requireInstance,
} from "../../packages/hub/src/storage/postgres/connection.ts";
import { decidingSession } from "../../packages/hub/src/storage/postgres/deciding-session.ts";
import { postgresText } from "../../packages/hub/src/storage/postgres/dialect.ts";
import { openPostgresStore } from "../../packages/hub/src/storage/postgres/recovery-store.ts";
import { migratePostgresHub } from "../../packages/hub/src/storage/postgres/schema.ts";
import {
  openSession,
  type PostgresSession,
} from "../../packages/hub/src/storage/postgres/session.ts";
import { standstill } from "../../packages/hub/src/storage/postgres/standstill.ts";
import * as recover from "../../packages/hub/src/storage/recover.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { ownDatabases } from "./postgres-own-databases.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const PATIENCE_MS = 60_000;
const address = process.env.JIG_HUB_POSTGRES_TEST_URL ?? "";
const session = (url: string) =>
  openSession({ url, timeoutMs: PATIENCE_MS }, standstill(PATIENCE_MS, false));

/** An empty Hub database. Each test's own is a copy of it. */
const template = await disposableDatabase(address, "storage", [], "C");
await migratePostgresHub(template.owner);
// Nobody may be connected to a database that is copied.
await template.owner.close({ timeout: 1 });
const admin = session(address);
const databases = ownDatabases(address, (text) => admin.send(text));
/** At most a few handles may stay open until a file's own later `afterAll`. */
const MAX_OPEN_HANDLES = 4;
let openHandles = 0;
function tracked(close: () => void): () => void {
  openHandles += 1;
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    openHandles -= 1;
    close();
  };
}
afterAll(async () => {
  const leaked = openHandles;
  databases.dropAll();
  admin.close();
  await template[Symbol.asyncDispose]();
  if (leaked > MAX_OPEN_HANDLES)
    throw new HubFixtureError(
      `${leaked} PostgreSQL handles left open after the last case (limit ${MAX_OPEN_HANDLES})`,
    );
});

const urls = new Map<string, string>();
type Config = connection.ListenerStorageConfig;
type Deciding = ReturnType<typeof decidingSession>;

// A store without a recovery log, as `openHubStorage` opens it.
const { connect, gatedWriter } = connection;
const opened = new WeakMap<object, Deciding>();
mock.module("../../packages/hub/src/storage/connection.ts", () => ({
  ...connection,
  connect(config: Config) {
    const url = urls.get(config.databasePath);
    if (!url) return connect(config);
    const deciding = decidingSession({ url, timeoutMs: PATIENCE_MS });
    try {
      requireInstance(deciding.db, config.instance);
    } catch (error) {
      deciding.close();
      throw error;
    }
    opened.set(deciding.db, deciding);
    return { sqlite: { close: tracked(deciding.close) }, db: deciding.db };
  },
  gatedWriter(db: Parameters<typeof gatedWriter>[0]) {
    const deciding = opened.get(db);
    return deciding
      ? connection.storeWriter(postgresEngine(deciding.transaction))
      : gatedWriter(db);
  },
}));

const { openSqliteStore } = recover;
mock.module("../../packages/hub/src/storage/recover.ts", () => ({
  ...recover,
  openSqliteStore(config: Config) {
    const url = urls.get(config.databasePath);
    if (!url) return openSqliteStore(config);
    const open = openPostgresStore({
      url,
      instance: config.instance,
      timeoutMs: PATIENCE_MS,
    });
    return async (...args: Parameters<typeof open>) => {
      const store = await open(...args);
      const close = store.close;
      return Object.defineProperty(store, "close", {
        value: tracked(() => close.call(store)),
      });
    };
  },
}));

type Value = string | number | bigint | null | Uint8Array;
type StoredRow = Record<string, unknown>;

const typeOf = (value: Value) => {
  if (typeof value === "string") return "::varchar";
  if (value instanceof Uint8Array) return "::bytea";
  if (value === null) return "";
  return typeof value === "bigint" || Number.isInteger(value)
    ? "::bigint"
    : "::float8";
};

/** The statement in PostgreSQL's words, its question marks numbered. */
function translated(text: string, values: readonly Value[]) {
  let at = 0;
  const numbered = text
    .split(/('(?:[^']|'')*')/)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(/\?(\d*)/g, (_, own) => `$${own || String(++at)}`),
    )
    .join("");
  return postgresText(numbered, values.map(typeOf));
}

const given = (value: unknown): Value => {
  if (typeof value === "boolean") return Number(value);
  return (value ?? null) as Value;
};
/** As a SQLite connection gives a value: a whole number, not a bigint. */
const plain = (value: unknown) =>
  typeof value === "bigint" ? Number(value) : value;

function sentTo(own: PostgresSession, asGiven: (value: unknown) => unknown) {
  return (text: string, asked: readonly unknown[]): StoredRow[] => {
    const values = asked.flat().map(given);
    return own
      .send(translated(text, values), values)
      .map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([name, value]) => [name, asGiven(value)]),
        ),
      );
  };
}

function createDatabase(databasePath: string): PostgresSession {
  const url = databases.copyOf(template.url.pathname.slice(1));
  urls.set(databasePath, url.href);
  return session(url.href);
}

/** What `VACUUM INTO` does. The server copies no database that is in use, so
 * the rows go one table after another, past the triggers and foreign keys. */
function copyInto(own: PostgresSession, databasePath: string) {
  const copy = createDatabase(databasePath);
  copy.send("SET session_replication_role='replica'");
  own.send("BEGIN ISOLATION LEVEL REPEATABLE READ");
  for (const { name } of own.send(
    `SELECT relname::text AS name FROM pg_class
      WHERE relkind='r' AND relnamespace=current_schema()::regnamespace AND relname<>'hub_schema'`,
  )) {
    const [found] = own.send(
      `SELECT json_agg(to_json(t))::text AS rows FROM "${name}" AS t`,
    );
    if (typeof found?.rows === "string")
      copy.send(
        `INSERT INTO "${name}" OVERRIDING SYSTEM VALUE
          SELECT * FROM json_populate_recordset(NULL::"${name}",$1::text::json)`,
        [found.rows],
      );
  }
  own.send("COMMIT");
  // The next row gets the number after the last one, as in SQLite.
  for (const { name } of copy.send(
    `SELECT relname::text AS name FROM pg_class JOIN pg_attribute ON attrelid=pg_class.oid
      WHERE relkind='r' AND relnamespace=current_schema()::regnamespace AND attname='rowid'::name`,
  ))
    copy.send(
      `SELECT setval(pg_get_serial_sequence('"${name}"','rowid'),max(rowid)) FROM "${name}"`,
    );
  copy.close();
}

/** The part of a SQLite connection that the storage tests use. */
export function postgresDatabase(databasePath: string): Database {
  return databaseOf(databasePath, createDatabase(databasePath));
}

/** Another connection to a database that stands in for this file. */
export function reopened(databasePath: string, safeIntegers = false): Database {
  const url = urls.get(databasePath);
  return databaseOf(databasePath, session(url ?? "no database"), {
    isOwner: false,
    asGiven: safeIntegers ? (value) => value : plain,
  });
}

const TRIGGER =
  /CREATE TRIGGER (\w+) ((?:AFTER|BEFORE) (?:INSERT|UPDATE|DELETE)) ON (\w+)\s+(?:WHEN ([\s\S]*?)\s+)?BEGIN\s+([\s\S]*?);?\s*END;?/;

/** A trigger of SQLite as the function and the trigger that PostgreSQL has. */
function triggerOf([, name, on, table, when, body]: readonly string[]) {
  const steps = (body ?? "").replace(
    /SELECT RAISE\(ABORT,\s*('[^']*')\)/g,
    "RAISE EXCEPTION $1",
  );
  // Gone with this session, so that the Hub's schema stays what it was.
  return `CREATE FUNCTION pg_temp.${name}() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN ${steps}; RETURN NEW; END $$;
    CREATE TRIGGER ${name} ${on} ON ${table} FOR EACH ROW
      ${when ? `WHEN (${when})` : ""} EXECUTE FUNCTION pg_temp.${name}()`;
}

function databaseOf(
  databasePath: string,
  own: PostgresSession,
  { isOwner, asGiven } = { isOwner: true, asGiven: plain },
): Database {
  const send = sentTo(own, asGiven);
  const change = (text: string, values: readonly unknown[]) => {
    if (/^\s*VACUUM INTO/i.test(text)) {
      copyInto(own, String(values.flat()[0]));
      return { changes: 0, lastInsertRowid: 0 };
    }
    // PostgreSQL wants to hear of which table a trigger is.
    const over = /^\s*DROP TRIGGER (\w+)/i.exec(text)?.[1];
    if (over) {
      const [on] = own.send(
        "SELECT tgrelid::regclass::text AS name FROM pg_trigger WHERE tgname=$1",
        [over],
      );
      own.send(`${text} ON ${on?.name}`);
      return { changes: 0, lastInsertRowid: 0 };
    }
    const isCounted =
      /^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(text) &&
      !/\bRETURNING\b/i.test(text);
    const rows = send(isCounted ? `${text} RETURNING 1 AS n` : text, values);
    return { changes: rows.length, lastInsertRowid: 0 };
  };
  const query = (text: string) => ({
    all: (...values: unknown[]) => send(text, values),
    get: (...values: unknown[]) => send(text, values)[0] ?? null,
    values: (...values: unknown[]) =>
      send(text, values).map((row) => Object.values(row)),
    run: (...values: unknown[]) => change(text, values),
  });
  const run = (text: string, ...values: unknown[]) => {
    let last = { changes: 0, lastInsertRowid: 0 };
    const trigger = TRIGGER.exec(text);
    if (trigger) {
      run(text.slice(0, trigger.index));
      own.send(triggerOf(trigger));
      return last;
    }
    for (const part of text.split(";"))
      if (part.trim()) last = change(part, values);
    return last;
  };
  const close = tracked(() => {
    if (isOwner) urls.delete(databasePath);
    own.close();
  });
  return {
    query,
    prepare: query,
    run,
    exec: run,
    transaction:
      <Arguments extends unknown[], Result>(
        work: (...values: Arguments) => Result,
      ) =>
      (...values: Arguments) => {
        own.send("BEGIN");
        try {
          const result = work(...values);
          own.send("COMMIT");
          return result;
        } catch (error) {
          own.send("ROLLBACK");
          throw error;
        }
      },
    close,
    [Symbol.dispose]: close,
  } as unknown as Database;
}
