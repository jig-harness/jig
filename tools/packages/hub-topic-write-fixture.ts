// Scope: a whole Hub for the tests of topics, and what its two stores hold after
// a call, on SQLite and on PostgreSQL. What a test sends it is in
// hub-topic-requests.ts, which needs no database server: whoever imports this
// file counts as a PostgreSQL test and takes a place in a shard.
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import type { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import type { ConfiguredRepository } from "../../packages/hub/src/storage/connection.ts";
import type { PushRuntimeConfig } from "../../packages/hub/src/push/runtime.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { openHub, type Scratch } from "./hub-enrollment-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

export * from "./hub-topic-requests.ts";

const server = process.env.JIG_HUB_POSTGRES_TEST_URL;
export const ENGINES: readonly string[] = server
  ? ["SQLite", "PostgreSQL"]
  : ["SQLite"];

const TOPIC_TABLES = [
  "topic",
  "topic_member",
  "topic_lead",
  "ask",
  "ask_revision",
  "ask_answer",
  "ask_link",
  "entry_comment",
  "topics_used",
] as const;

/** Puts one SQLite store, with what is in its log, in the place of another. */
function copyStore(from: string, to: string): void {
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(to + suffix, { force: true });
  for (const suffix of ["", "-wal"])
    if (existsSync(from + suffix)) copyFileSync(from + suffix, to + suffix);
}

type Row = Readonly<Record<string, unknown>>;

/** A Hub that Alice and Bob use, and what its stores hold. */
export async function openTopicHub(
  engine: string,
  scratch: Scratch,
  options: {
    readonly quarantine?: boolean;
    readonly repositories?: readonly ConfiguredRepository[];
    readonly wrapLog?: (log: HostedRecoveryLog) => HostedRecoveryLog;
    readonly onDefect?: (phase: string) => void;
    /** How the Hub sends notices to devices. Without it, it sends none. */
    readonly push?: PushRuntimeConfig;
    /** The dashboard that the Hub serves. */
    readonly relay?: ReturnType<typeof loadRelay>;
  } = {},
) {
  const database =
    engine === "PostgreSQL"
      ? await disposableDatabase(server ?? "", "storage", [], "C")
      : undefined;
  const hub = await openHub(scratch, "hub", {
    ...options,
    ...(database ? { postgres: { url: database.url.href } } : {}),
  });
  await hub.admin.allowViewer(terms);
  await hub.admin.allowViewer({ ...terms, viewer: "front:bob@example.com" });
  const logPath = join(scratch.directory, "hub.anchor");

  const { databasePath } = hub.config;
  const before = `${databasePath}.before`;
  const name = database?.url.pathname.slice(1) ?? "";
  /** As the server's owner, while nobody is connected to the database. */
  async function onServer(...statements: readonly string[]) {
    await database?.owner.close({ timeout: 1 });
    await using sql = new SQL(server ?? "", { max: 1 });
    for (const statement of statements) await sql.unsafe(statement);
  }

  async function onServerDatabase(statement: string) {
    await using sql = new SQL(database?.url.href ?? "", { max: 1 });
    await sql.unsafe(statement);
  }

  async function rows(table: string, where = "true"): Promise<readonly Row[]> {
    const query = `SELECT * FROM ${table} WHERE ${where}`;
    if (!database) {
      using db = new Database(databasePath, { readonly: true });
      return db.query<Row, []>(query).all();
    }
    await using sql = new SQL(database.url.href, { max: 1 });
    return await sql.unsafe<Row[]>(query);
  }
  /** Rows as text in one order, so two engines and two moments compare. */
  const sorted = (found: readonly Row[]) =>
    found
      .map((row) =>
        JSON.stringify(row, (_key, value: unknown) =>
          typeof value === "bigint" || typeof value === "number"
            ? String(value)
            : value,
        ),
      )
      .sort((left, right) => left.localeCompare(right));

  return {
    hub,
    rows,
    /** What the Hub knows of topics: their rows, events and receipts. */
    async state(): Promise<Readonly<Record<string, readonly string[]>>> {
      const state: Record<string, readonly string[]> = {};
      for (const table of TOPIC_TABLES)
        state[table] = sorted(await rows(table));
      state.events = sorted(await rows("event_record", "family='topic-event'"));
      state.receipts = sorted(
        await rows(
          "replay",
          "operation LIKE 'topic.%' OR operation LIKE 'decision.%' OR operation LIKE 'task.%'",
        ),
      );
      return state;
    },
    /** Every entry and every text in the permanent log. */
    log() {
      using db = new Database(logPath, { readonly: true });
      return {
        entries: db.query<Row, []>("SELECT * FROM recovery_entry").all(),
        payloads: db.query<Row, []>("SELECT * FROM recovery_payload").all(),
        texts: db
          .query<{ object_id: string; bytes: Uint8Array }, []>(
            "SELECT object_id,bytes FROM recovery_evidence ORDER BY object_id",
          )
          .all(),
      };
    },
    /** Changes the stored rows as no operation does yet, while the Hub is off. */
    change: (statement: string) =>
      hub.restart(0, "reconcile", async () => {
        if (database) return onServerDatabase(statement);
        using db = new Database(databasePath);
        db.run(statement);
      }),
    /** The same while the Hub runs, as another write of it would land between two
     * steps of a call. */
    async changeNow(statement: string) {
      if (database) return onServerDatabase(statement);
      using db = new Database(databasePath);
      db.run("PRAGMA busy_timeout=5000");
      // Only the Hub folds its log. It pauses when another connection does.
      db.run("PRAGMA wal_autocheckpoint=0");
      db.run(statement);
    },
    /** Keeps the database as it is now, before the topics of a test. */
    keep: () =>
      hub.restart(0, "reconcile", async () => {
        if (!database) return copyStore(databasePath, before);
        await onServer(`CREATE DATABASE ${name}_before TEMPLATE ${name}`);
      }),
    /** Loses the database, and builds it again from the kept one and the log. */
    rebuild: () =>
      hub.restart(0, "restore", async () => {
        if (!database) return copyStore(before, databasePath);
        await onServer(
          `DROP DATABASE ${name} WITH (FORCE)`,
          `ALTER DATABASE ${name}_before RENAME TO ${name}`,
        );
      }),
    async [Symbol.asyncDispose]() {
      await hub[Symbol.asyncDispose]();
      await database?.[Symbol.asyncDispose]();
    },
  };
}
export type TopicHub = Awaited<ReturnType<typeof openTopicHub>>;
