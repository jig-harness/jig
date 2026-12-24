import { observedQueries } from "./observed-queries.ts";
import { countLoopRead, measureLoopWork } from "../adapters/loop-stalls.ts";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { setImmediate } from "node:timers/promises";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQL } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { readQuery, storageFailure } from "./connection.ts";
import { feedOperations } from "./feed.ts";
import type { RepairPresence } from "./host-load.ts";
import { operatorOperations } from "./operator-resolution.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { KEPT_CHANGES, keptChangeTimes } from "./source-change.ts";
import { keepStatements } from "./statements.ts";
import type { MeasurementReader } from "./measurement/boundary.ts";
import { readRowRounds, type RowRounds } from "./measurement/row-rounds.ts";
import {
  type EndedOutcome,
  readEndedWork,
} from "./measurement/host-metrics.ts";
import { workItemOperations, type WorkItems } from "./work-items.ts";
import { sliceWorkRead, type WorkReadRows } from "./work-read-rows.ts";

type KeepDerived = Parameters<typeof feedOperations>[1];
type ReadStorage = ReturnType<typeof workItemOperations> &
  Omit<ReturnType<typeof feedOperations>, "keepSnapshot"> &
  Omit<ReturnType<typeof operatorOperations>, "resolveEffect"> & {
    /** Review rounds at the same SQLite snapshot as the rows that name them. */
    readonly rowRounds: (
      reader: MeasurementReader,
      workIds: readonly string[],
    ) => ReadonlyMap<string, RowRounds>;
    /** A machine's day at the same SQLite snapshot and moment as the rows. */
    readonly endedWork: (
      reader: MeasurementReader,
      hostId: string,
      outcome: EndedOutcome,
    ) => ReturnType<typeof readEndedWork>;
  };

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

/** Admit one reader at a time, in arrival order. Readers that share the thread
 * would all finish last, and many of them together would all miss their
 * deadline. A caller whose signal ends leaves the queue at once. */
export function readerQueue() {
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
  presence: RepairPresence,
  admitted = readerQueue(),
) {
  // Stored facts this Hub's readers keep between reads; never shared with
  // another Hub in the same process.
  const keptChanges = keptChangeTimes();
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
      using reader = new Database(databasePath, {
        readonly: true,
        strict: true,
        safeIntegers: true,
      });
      keepStatements(reader);
      const nowMs = typeof at === "number" ? at : at();
      reader.run("BEGIN");
      reader
        .query("SELECT generation FROM instance_root WHERE singleton=1")
        .get();
      const db = observedQueries(
        drizzle(reader),
        new Map([[KEPT_CHANGES, keptChanges]]),
      );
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
      const rowRounds = (
        reader: MeasurementReader,
        workIds: readonly string[],
      ) => readQuery(() => readRowRounds(db, reader, workIds, nowMs));
      const endedWork = (
        reader: MeasurementReader,
        hostId: string,
        outcome: EndedOutcome,
      ) => readQuery(() => readEndedWork(db, reader, hostId, outcome, nowMs));
      const { keepSnapshot: _keep, ...feed } = feedOperations(
        db,
        keep,
        presence.changedHosts,
      );
      const { resolveEffect: _resolve, ...operator } = operatorOperations(
        mutate,
        db,
        now,
      );
      const turn = readTurn(setImmediate, signal);
      await turn(true);
      return await run(
        {
          ...workItemOperations(db, now, readRows, presence.serves),
          ...feed,
          ...operator,
          rowRounds,
          endedWork,
        },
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
  const found = await sliceWorkRead(storage.prepareWorkItems(...args), turn);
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
