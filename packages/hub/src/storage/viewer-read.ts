import { dropped } from "../../../../plugin/shared/dropped.ts";
import { observedQueries } from "./observed-queries.ts";
import { countLoopRead, measureLoopWork } from "../adapters/loop-stalls.ts";
import { setImmediate, setTimeout } from "node:timers/promises";
import { type SQL, sql } from "drizzle-orm/sql";
import { first, readQuery, storageFailure } from "./connection.ts";
import { feedOperations } from "./feed.ts";
import type { RepairPresence } from "./host-load.ts";
import { operatorOperations } from "./operator-resolution.ts";
import type { RecoveryMutation } from "./recovered.ts";
import type { RecoveryStore, StoreReader } from "./recovery-store.ts";
import { KEPT_CHANGES, keptChangeTimes } from "./source-change.ts";
import type { MeasurementReader } from "./measurement/boundary.ts";
import { readCacheUse } from "./measurement/caching.ts";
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
import {
  attemptRecords,
  type AttemptRecordsRead,
} from "./measurement/attempt-records.ts";
import {
  isUnreadableRecord,
  markPastDamage,
  type PastDamage,
  triedEach,
} from "./past-damage.ts";
import { prepareFrom } from "./prepare-items.ts";
import { workItemOperations, type WorkItems } from "./work-items.ts";
import { sliceWorkRead, type WorkReadRows } from "./work-read-rows.ts";

type KeepDerived = Parameters<typeof feedOperations>[1];
export type ReadStorage = ReturnType<typeof workItemOperations> &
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
    /** What the last days' runs read from the prompt cache, line by line. */
    readonly cacheUse: () => ReturnType<typeof readCacheUse>;
    readonly healthTotals: (
      reader: MeasurementReader,
      query: CycleQuery,
    ) => ReturnType<typeof readHealthTotals>;
    /** Every attempt of the work that the reader may see. */
    readonly attemptRecords: (reader: MeasurementReader) => AttemptRecordsRead;
    /** The damaged items that this read has gone past, by work ID. Absent from
     * a strict read. What such a read answers is never kept for another one. */
    readonly damaged?: PastDamage["found"];
    /** Those of them that no list shows. */
    readonly unlisted?: PastDamage["unlisted"];
  };

/** How long a read may keep the thread before others get a turn. */
const SLICE_MS = 8;

/** Leave time for listeners between groups of synchronous SQLite operations. */
function readTurn(nextTurn: () => Promise<void>, signal?: AbortSignal) {
  let deadline = performance.now() + SLICE_MS;
  return async (force = false) => {
    signal?.throwIfAborted();
    if (!force && performance.now() < deadline) return;
    await nextTurn();
    signal?.throwIfAborted();
    deadline = performance.now() + SLICE_MS;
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
  openings: KeptOpenings = keptOpenings(),
  report: (past: PastDamage) => void = () => undefined,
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
    /** Read only while nobody else asks: the next reader ends this one, and it
     * leaves the thread for as long as it has it. */
    givesWay = false,
    /** Go past damaged items. Only `goingPastDamage` asks for it. */
    goesPast = false,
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
      const pinned = new Map<string, unknown>([
        [KEPT_CHANGES, goesPast ? keptChangeTimes() : keptChanges],
      ]);
      const past = goesPast ? markPastDamage(pinned) : undefined;
      const db = observedQueries(opened.db, pinned);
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
      ) =>
        // A row whose rounds rest on a damaged record shows none.
        new Map(
          triedEach(db, workIds, (ids) =>
            readQuery(() => [...readRowRounds(db, reader, ids, nowMs)]),
          ),
        );
      const endedWork = (
        reader: MeasurementReader,
        hostId: string,
        outcome: EndedOutcome,
      ) => readQuery(() => readEndedWork(db, reader, hostId, outcome, nowMs));
      const deliveredUsage = (reader: MeasurementReader, days: 7 | 14) =>
        readDeliveredUsage(db, reader, days, nowMs);
      const cacheUse = () => readCacheUse(db, readRows, nowMs);
      const healthTotals = (reader: MeasurementReader, query: CycleQuery) =>
        readHealthTotals(
          db,
          reader,
          query,
          nowMs,
          goesPast ? keptOpenings() : openings,
        );
      const recordsFor = (reader: MeasurementReader) =>
        attemptRecords(db, reader, nowMs);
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
      const turn = readTurn(
        givesWay ? () => setTimeout(SLICE_MS) : setImmediate,
        signal,
      );
      await turn(true);
      const answer = await run(
        {
          ...workItemOperations(db, now, readRows, presence.serves),
          ...feed,
          ...operator,
          rowRounds,
          endedWork,
          deliveredUsage,
          cacheUse,
          healthTotals,
          attemptRecords: recordsFor,
          ...(past ? { damaged: past.found, unlisted: past.unlisted } : {}),
        },
        turn,
      );
      if (past) report(past);
      return answer;
    } catch (error) {
      signal?.throwIfAborted();
      throw storageFailure(error);
    } finally {
      reader?.close();
      leave();
    }
  };
}

/** A reader that reads strictly. Only when a damaged record ended that, it
 * reads again and goes past the items that have one, so healthy records never
 * take another way. */
export const goingPastDamage =
  (readViewer: ReturnType<typeof viewerRead>): typeof readViewer =>
  async (at, run, signal, givesWay) => {
    try {
      return await readViewer(at, run, signal, givesWay);
    } catch (error) {
      if (!isUnreadableRecord(error)) throw error;
      dropped(error, "the read is made again, past the damaged items");
    }
    return readViewer(at, run, signal, givesWay, true);
  };

/** Past damage the links are read item by item, at the position of the rows. */
const linksPast = (
  storage: Pick<ReadStorage, "linkedItems">,
  items: WorkItems["items"],
  [repositories, , , , options]: Parameters<ReadStorage["prepareWorkItems"]>,
): NonNullable<WorkItems["links"]> =>
  new Map(
    items.flatMap(({ workId, item, unreadable }) =>
      unreadable
        ? []
        : [
            [
              workId,
              storage.linkedItems(
                item,
                options?.linkedRepositories ?? repositories,
              ),
            ] as const,
          ],
    ),
  );

export async function scanWork(
  storage: Pick<
    ReadStorage,
    "prepareWorkItems" | "prepareItems" | "linkedItems" | "damaged"
  >,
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
    measureLoopWork(() => {
      const items = found.items(start, start + 4, managed, records);
      visit(items, storage.damaged ? linksPast(storage, items, args) : links);
    });
  }
  return found.fields;
}
