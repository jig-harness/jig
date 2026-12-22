// Opens one engine as the REAL hub storage operations plus the candidate read
// model. SQLite uses connection.ts (connect, gatedWriter); PostgreSQL uses the
// test adapter. Every decision that advances the work partition runs the
// layout's maintenance hook inside the same transaction.
import type { Database } from "bun:sqlite";
import { sql } from "drizzle-orm/sql";
import {
  connect,
  contention,
  type Decision,
  type Mutate,
  type Queries,
  gatedWriter,
  readHead,
} from "../../../packages/hub/src/storage/connection.ts";
import { directoryOperations } from "../../../packages/hub/src/storage/directory.ts";
import {
  addInvalidation,
  type RecordedObservation,
  sourceOperations,
} from "../../../packages/hub/src/storage/source.ts";
import { workOperations } from "../../../packages/hub/src/storage/work.ts";
import {
  type Engine,
  type Layout,
  type Raw,
  type Row,
  layouts,
} from "./layouts.ts";
import {
  type Bridge,
  openBridge,
  operationQueries,
  postgresMutate,
  toPostgres,
  undo,
} from "./postgres.ts";
import type { Hook } from "./project.ts";

export const instance = {
  instanceId: "bench",
  generation: 1,
  manifestDigest: "manifest",
} as const;

export interface Target {
  readonly engine: Engine;
  /** SQLite database file, or PostgreSQL connection URL. */
  readonly location: string;
}

export function sqliteRaw(db: Database): Raw {
  return {
    engine: "sqlite",
    all: <T = Row>(text: string, params: unknown[] = []) =>
      db.query(text).all(...(params as never[])) as T[],
    run: (text, params = []) => void db.query(text).run(...(params as never[])),
  };
}

export function postgresRaw(bridge: Bridge): Raw {
  // Numbers travel as text so the server infers each parameter from context.
  const text = (params: unknown[]) =>
    params.map((p) => (typeof p === "number" ? String(p) : p));
  return {
    engine: "postgres",
    all: <T = Row>(statement: string, params: unknown[] = []) =>
      bridge.exec(toPostgres(statement), text(params)) as T[],
    run: (statement, params = []) =>
      void bridge.exec(toPostgres(statement), text(params)),
  };
}

/** What the last operation did: the work sequence it produced and its lock wait. */
interface Context {
  hook: Hook | undefined;
  seq: number;
  waitMs: number;
  /** When the caller first asked for the lock, before any retry. */
  entered: number;
  raw: Raw;
}

/** The hub queues its decisions in one gated writer. Separate processes poll
 * for the lock instead. SQLite's own busy handler sleeps in steps that grow to
 * 100 ms, which would hide a few milliseconds of work behind its tail, so each
 * attempt gives up after a few milliseconds and starts again. */
const busyPollMs = 3;
const lockDeadlineMs = 10_000;

function hooked(base: Mutate, ctx: Context): Mutate {
  return (partition, alsoLock, decide) => {
    return base(partition, alsoLock, (tx: Queries) => {
      ctx.waitMs = performance.now() - ctx.entered;
      const result = decide(tx);
      if (result.ok && result.changed && partition === "work") {
        const head = readHead(tx, "work");
        ctx.seq = (head?.sequence ?? 0) + 1;
        ctx.hook?.(ctx.raw, ctx.seq);
      }
      return result;
    });
  };
}

export type Operations = ReturnType<typeof sourceOperations<Decision>> &
  ReturnType<typeof workOperations<Decision>> &
  ReturnType<typeof directoryOperations<Decision>>;

export interface Outcome<T> {
  readonly result: T;
  /** Work sequence of the committed change; 0 when the work partition did not move. */
  readonly seq: number;
  readonly waitMs: number;
}

export interface Store {
  readonly engine: Engine;
  readonly raw: Raw;
  readonly layout: Layout;
  readonly ops: Operations;
  busy: number;
  act<T>(hook: Hook | undefined, call: (ops: Operations) => T): Outcome<T>;
  transaction<T>(consistent: boolean, body: (r: Raw) => T): T;
  /** How long the last `transaction` took to begin; on SQLite, the lock wait. */
  beginMs: number;
  head(): number;
  sizeKiB(): number;
  close(): void;
}

function open(target: Target, ctx: Context) {
  if (target.engine === "sqlite") {
    const { sqlite, db } = connect({ databasePath: target.location, instance });
    sqlite.exec(`PRAGMA busy_timeout=${busyPollMs}`);
    ctx.raw = sqliteRaw(sqlite);
    return {
      q: db as unknown as Queries,
      mutate: gatedWriter(db),
      close: () => sqlite.close(),
      begin: () => "BEGIN IMMEDIATE",
    };
  }
  const bridge = openBridge(target.location);
  const q = operationQueries(bridge);
  ctx.raw = postgresRaw(bridge);
  return {
    q,
    mutate: postgresMutate(bridge, q),
    close: () => bridge.close(),
    begin: (c: boolean) =>
      c ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN",
  };
}

/** The candidate layouts maintain the item rows under test themselves
 * (project.ts), so an observation here commits only its obligation. The
 * package's own projection writes the same tables under other item keys. */
const obligationOnly = (
  tx: Queries,
  { partition, target }: RecordedObservation,
  delta: string,
) => addInvalidation(tx, partition, target, delta);

export function openStore(target: Target, layoutName: "copy" | "pin"): Store {
  const ctx: Context = {
    hook: undefined,
    seq: 0,
    waitMs: 0,
    entered: 0,
    raw: undefined as unknown as Raw,
  };
  const opened = open(target, ctx);
  const mutate = hooked(opened.mutate, ctx);
  const ops = {
    ...sourceOperations(opened.q, mutate, obligationOnly),
    ...workOperations(opened.q, mutate),
    ...directoryOperations(opened.q, mutate),
  };
  const layout = layouts[layoutName];
  const store: Store = {
    engine: target.engine,
    raw: ctx.raw,
    layout,
    ops,
    busy: 0,
    beginMs: 0,
    act(hook, call) {
      ctx.entered = performance.now();
      for (;;) {
        ctx.hook = hook;
        ctx.seq = 0;
        const result = call(ops);
        ctx.hook = undefined;
        if (!isBusy(result) || expired(ctx.entered))
          return { result, seq: ctx.seq, waitMs: ctx.waitMs };
        store.busy++;
      }
    },
    transaction(consistent, body) {
      const entered = performance.now();
      for (;;) {
        try {
          ctx.raw.run(opened.begin(consistent));
          break;
        } catch (error) {
          if (!contention(error) || expired(entered)) throw error;
          store.busy++;
        }
      }
      store.beginMs = performance.now() - entered;
      try {
        const value = body(ctx.raw);
        ctx.raw.run("COMMIT");
        return value;
      } catch (error) {
        undo(() => ctx.raw.run("ROLLBACK"), error);
      }
    },
    head: () =>
      Number(
        opened.q.all<{ applied_seq: bigint }>(
          sql`SELECT applied_seq FROM partition_head WHERE p='work'`,
        )[0]?.applied_seq,
      ),
    sizeKiB: () => sizeKiB(ctx.raw, layout.tables),
    close: opened.close,
  };
  return store;
}

const expired = (since: number) => performance.now() - since > lockDeadlineMs;

function isBusy(result: unknown): boolean {
  const decision = result as Partial<Decision> | undefined;
  return decision?.ok === false && decision.code === "busy";
}

/** Allocated bytes of the layout's tables and their indexes, in KiB. */
export function sizeKiB(r: Raw, tables: readonly string[]): number {
  const names = tables.map((t) => `'${t}'`).join(",");
  const query =
    r.engine === "sqlite"
      ? `SELECT sum(pgsize) AS bytes FROM dbstat WHERE name IN (SELECT name FROM sqlite_master WHERE tbl_name IN (${names}))`
      : `SELECT sum(pg_total_relation_size(c.oid)) AS bytes FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relname IN (${names})`;
  return Number(r.all(query)[0]?.bytes ?? 0) / 1024;
}
