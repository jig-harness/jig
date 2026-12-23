import { observedQueries } from "./observed-queries.ts";
import { countLoopRead, measureLoopWork } from "../adapters/loop-stalls.ts";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { setImmediate } from "node:timers/promises";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQL } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { storageFailure } from "./connection.ts";
import { feedOperations } from "./feed.ts";
import { operatorOperations } from "./operator-resolution.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { keepStatements } from "./statements.ts";
import { workItemOperations, type WorkItems } from "./work-items.ts";
import { sliceWorkRead, type WorkReadRows } from "./work-read-rows.ts";

type PushSnapshot = Pick<ReturnType<typeof workItemOperations>, "workItem"> &
  Pick<
    ReturnType<typeof feedOperations>,
    "openPullIds" | "feedPosition" | "escalatedEffectsOf" | "mergeWishOf"
  >;

type KeepDerived = Parameters<typeof feedOperations>[1];
type ReadStorage = ReturnType<typeof workItemOperations> &
  Omit<ReturnType<typeof feedOperations>, "keepSnapshot"> &
  Omit<ReturnType<typeof operatorOperations>, "resolveEffect">;

const dialect = new SQLiteSyncDialect();

/** Leave time for listeners between groups of synchronous SQLite operations. */
function readTurn(nextTurn: () => Promise<void>, signal?: AbortSignal) {
  const sliceMs = 8;
  let deadline = performance.now() + sliceMs;
  return async (force = false) => {
    signal?.throwIfAborted();
    if (!force && performance.now() < deadline) return;
    await nextTurn();
    signal?.throwIfAborted();
    deadline = performance.now() + sliceMs;
  };
}
export type ReadTurn = ReturnType<typeof readTurn>;

function openReadSnapshot(databasePath: string): Database {
  const reader = new Database(databasePath, {
    readonly: true,
    strict: true,
    safeIntegers: true,
  });
  try {
    keepStatements(reader);
    reader.run("BEGIN");
    reader
      .query("SELECT generation FROM instance_root WHERE singleton=1")
      .get();
    return reader;
  } catch (error) {
    reader.close();
    throw error;
  }
}

/** Pin the push feed serial and its inputs before yielding. This reader is
 * held only while building one baseline and has no viewer waiting behind it. */
export function pushSnapshot(databasePath: string, keep: KeepDerived) {
  return async <T>(
    atMs: number,
    run: (storage: PushSnapshot, turn: ReadTurn) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> => {
    signal.throwIfAborted();
    using reader = measureLoopWork(() => openReadSnapshot(databasePath));
    const db = observedQueries(drizzle(reader));
    const { workItem } = workItemOperations(db, () => atMs);
    const { openPullIds, feedPosition, escalatedEffectsOf, mergeWishOf } =
      feedOperations(db, keep);
    return await run(
      { workItem, openPullIds, feedPosition, escalatedEffectsOf, mergeWishOf },
      readTurn(setImmediate, signal),
    );
  };
}

/** Admit one reader at a time, in arrival order. Readers that share the thread
 * would all finish last, and many of them together would all miss their
 * deadline. A caller whose signal ends leaves the queue at once. */
function readerQueue() {
  let last = Promise.resolve();
  return async (signal?: AbortSignal): Promise<() => void> => {
    const previous = last;
    const done = Promise.withResolvers<void>();
    last = previous.then(() => done.promise);
    const ended = Promise.withResolvers<never>();
    const leave = () => ended.reject(signal?.reason);
    signal?.addEventListener("abort", leave, { once: true });
    try {
      signal?.throwIfAborted();
      await Promise.race([previous, ended.promise]);
      return done.resolve;
    } catch (error) {
      done.resolve();
      throw error;
    } finally {
      signal?.removeEventListener("abort", leave);
    }
  };
}

/** Keep a short-lived SQLite snapshot over yields. The ordinary reader and
 * the writer stay free to handle other requests and commit later decisions.
 * The log can be folded only between two readers, so that happens here. */
export function viewerRead(
  databasePath: string,
  mutate: RecoveryMutation,
  keep: KeepDerived,
  foldLog: () => Promise<void>,
) {
  const admitted = readerQueue();
  return async <T>(
    /** The moment to read at. A function is asked once the reader is admitted,
     * in the same turn that pins what it reads. */
    at: number | (() => number),
    run: (storage: ReadStorage, turn: ReadTurn) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    const leave = await admitted(signal);
    try {
      await foldLog();
      signal?.throwIfAborted();
      const nowMs = typeof at === "number" ? at : at();
      using reader = openReadSnapshot(databasePath);
      const db = observedQueries(drizzle(reader));
      const readRows: WorkReadRows = function* <Row>(query: SQL) {
        const { sql, params } = dialect.sqlToQuery(query);
        for (const row of reader
          .query<Row, SQLQueryBindings[]>(sql)
          .iterate(...(params as SQLQueryBindings[]))) {
          countLoopRead(1);
          yield row;
        }
      };
      const now = () => nowMs;
      const { keepSnapshot: _keep, ...feed } = feedOperations(db, keep);
      const { resolveEffect: _resolve, ...operator } = operatorOperations(
        mutate,
        db,
        now,
      );
      const turn = readTurn(setImmediate, signal);
      await turn(true);
      return await run(
        { ...workItemOperations(db, now, readRows), ...feed, ...operator },
        turn,
      );
    } catch (error) {
      signal?.throwIfAborted();
      throw storageFailure(error);
    } finally {
      leave();
    }
  };
}

export async function scanWork(
  storage: Pick<ReadStorage, "prepareWorkItems">,
  turn: ReadTurn,
  args: Parameters<ReadStorage["prepareWorkItems"]>,
  visit: (items: WorkItems["items"], links: WorkItems["links"]) => void,
) {
  const found = storage.prepareWorkItems(...args);
  if (!found.count) return found.fields;
  await turn(true);
  const records = found.records();
  await turn(true);
  const publications = found.publications();
  const managed = publications && (await sliceWorkRead(publications, turn));
  await turn(true);
  const linked = found.links(managed);
  const links = linked && (await sliceWorkRead(linked, turn));
  for (let start = 0; start < found.count; start += 4) {
    await turn();
    measureLoopWork(() =>
      visit(found.items(start, start + 4, managed, records), links),
    );
  }
  return found.fields;
}
