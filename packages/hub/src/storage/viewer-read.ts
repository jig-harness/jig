import { observedQueries } from "./observed-queries.ts";
import { countLoopRead, measureLoopWork } from "../adapters/loop-stalls.ts";
import { setImmediate } from "node:timers/promises";
import { type SQL, sql } from "drizzle-orm/sql";
import {
  first,
  forLists,
  isDamagedRecord,
  readQuery,
  storageFailure,
} from "./connection.ts";
import { feedOperations } from "./feed.ts";
import type { RepairPresence } from "./host-load.ts";
import { operatorOperations } from "./operator-resolution.ts";
import type { RecoveryMutation } from "./recovered.ts";
import type { RecoveryStore, StoreReader } from "./recovery-store.ts";
import { KEPT_CHANGES, keptChangeTimes } from "./source-change.ts";
import type { MeasurementReader } from "./measurement/boundary.ts";
import {
  type CycleQuery,
  type KeptOpenings,
  keptOpenings,
  readHealthTotals,
} from "./measurement/cycle-times.ts";
import { readDeliveredUsage } from "./measurement/delivered.ts";
import { readRowRounds, type RowRounds } from "./measurement/row-rounds.ts";
import {
  type EndedOutcome,
  readEndedWork,
} from "./measurement/host-metrics.ts";
import { prepareFrom } from "./prepare-items.ts";
import type { DamagedWork } from "./damaged-work.ts";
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
    /** What the merges of the last days used, one merge after another. */
    readonly deliveredUsage: (
      reader: MeasurementReader,
      days: 7 | 14,
    ) => ReturnType<typeof readDeliveredUsage>;
    readonly healthTotals: (
      reader: MeasurementReader,
      query: CycleQuery,
    ) => ReturnType<typeof readHealthTotals>;
  };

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
 * deadline. A caller whose signal ends leaves the queue at once. A reader that
 * gives way is ended by the next one to arrive, waiting or reading. */
export function readerQueue() {
  let last = Promise.resolve();
  let givingWay: AbortController | undefined;
  return async (
    signal?: AbortSignal,
    giveWay?: AbortController,
  ): Promise<() => void> => {
    givingWay?.abort();
    givingWay = giveWay;
    const previous = last;
    const done = Promise.withResolvers<void>();
    last = previous.then(() => done.promise);
    const ended = Promise.withResolvers<never>();
    const leave = () => ended.reject(signal?.reason);
    signal?.addEventListener("abort", leave, { once: true });
    try {
      signal?.throwIfAborted();
      await Promise.race([previous, ended.promise]);
      return () => {
        if (givingWay === giveWay) givingWay = undefined;
        done.resolve();
      };
    } catch (error) {
      if (givingWay === giveWay) givingWay = undefined;
      done.resolve();
      throw error;
    } finally {
      signal?.removeEventListener("abort", leave);
    }
  };
}

/** Keep a short-lived snapshot over yields. The ordinary reader and
 * the writer stay free to handle other requests and commit later decisions.
 * The log can be folded only between two readers, so that happens here. */
export function viewerRead(
  openReader: RecoveryStore["openReader"],
  mutate: RecoveryMutation,
  keep: KeepDerived,
  foldLog: () => Promise<void>,
  presence: RepairPresence,
  admitted = readerQueue(),
  damaged?: DamagedWork,
  openings: KeptOpenings = keptOpenings(),
) {
  // Stored facts this Hub's readers keep between reads; never shared with
  // another Hub in the same process.
  const keptChanges = keptChangeTimes();
  return async <T>(
    /** The moment to read at. A function is asked once the reader is admitted,
     * in the same turn that pins what it reads. */
    at: number | (() => number),
    run: (storage: ReadStorage, turn: ReadTurn) => Promise<T>,
    given?: AbortSignal,
    /** Read only while nobody else asks: the next reader ends this one. */
    givesWay = false,
  ): Promise<T> => {
    const yielding = givesWay ? new AbortController() : undefined;
    const signal = yielding
      ? AbortSignal.any([yielding.signal, ...(given ? [given] : [])])
      : given;
    const leave = await admitted(signal, yielding);
    let reader: StoreReader | undefined;
    try {
      await foldLog();
      signal?.throwIfAborted();
      const opened = openReader();
      reader = opened;
      const nowMs = typeof at === "number" ? at : at();
      opened.db.run(sql`BEGIN`);
      first(
        opened.db,
        sql`SELECT generation FROM instance_root WHERE singleton=1`,
      );
      opened.db.run(sql`SAVEPOINT reading`);
      const goOn = () => opened.db.run(sql`ROLLBACK TO reading`);
      const pinned = () =>
        observedQueries(opened.db, new Map([[KEPT_CHANGES, keptChanges]]));
      // Totals, rounds and what a Hub keeps of them are read strictly. The
      // lists have a connection and pins of their own.
      const db = pinned();
      const lists = forLists(pinned(), goOn);
      const readRows: WorkReadRows = function* <Row>(query: SQL) {
        for (const row of opened.rows<Row>(query)) {
          countLoopRead(1);
          yield row;
        }
      };
      const now = () => nowMs;
      const rowRounds = (
        reader: MeasurementReader,
        workIds: readonly string[],
      ) => {
        try {
          return readQuery(() => readRowRounds(db, reader, workIds, nowMs));
        } catch (error) {
          // The rows of the same page can still be read.
          if (isDamagedRecord(error)) goOn();
          throw error;
        }
      };
      const endedWork = (
        reader: MeasurementReader,
        hostId: string,
        outcome: EndedOutcome,
      ) => readQuery(() => readEndedWork(db, reader, hostId, outcome, nowMs));
      const deliveredUsage = (reader: MeasurementReader, days: 7 | 14) =>
        readDeliveredUsage(db, reader, days, nowMs);
      const healthTotals = (reader: MeasurementReader, query: CycleQuery) =>
        readHealthTotals(db, reader, query, nowMs, openings);
      const { keepSnapshot: _keep, ...feed } = feedOperations(
        db,
        keep,
        presence.changedHosts,
        lists,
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
          ...workItemOperations(db, now, readRows, presence.serves, {
            db: lists,
            ...(damaged ? { damaged } : {}),
          }),
          ...feed,
          ...operator,
          rowRounds,
          endedWork,
          deliveredUsage,
          healthTotals,
        },
        turn,
      );
    } catch (error) {
      signal?.throwIfAborted();
      throw storageFailure(error);
    } finally {
      reader?.close();
      leave();
    }
  };
}

export async function scanWork(
  storage: Pick<ReadStorage, "prepareWorkItems" | "prepareItems">,
  turn: ReadTurn,
  args: Parameters<ReadStorage["prepareWorkItems"]>,
  visit: (items: WorkItems["items"], links: WorkItems["links"]) => void,
) {
  const found = await sliceWorkRead(storage.prepareWorkItems(...args), turn);
  const { workIds } = found;
  if (!workIds.length) return found.fields;
  await turn(true);
  const records = found.records();
  await turn(true);
  const publications = found.publications();
  const managed = publications && (await sliceWorkRead(publications, turn));
  await turn(true);
  const linked = found.links(managed);
  const links = linked && (await sliceWorkRead(linked, turn));
  for (let start = 0; start < workIds.length; start += 4) {
    await sliceWorkRead(prepareFrom(storage, workIds, start), turn);
    await turn();
    measureLoopWork(() =>
      visit(found.items(start, start + 4, managed, records), links),
    );
  }
  return found.fields;
}
