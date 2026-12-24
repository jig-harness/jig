import { Database } from "bun:sqlite";
import { setImmediate } from "node:timers/promises";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type AccountUse, accountUseOperations } from "./account-use.ts";
import type { Queries } from "./connection.ts";
import { feedOperations } from "./feed.ts";
import { type RepairContact, repairPresence } from "./host-load.ts";
import { observedQueries } from "./observed-queries.ts";
import { keepStatements } from "./statements.ts";
import { readerQueue, viewerRead } from "./viewer-read.ts";

/** Run a Health slot-use read on a short-lived snapshot sharing the viewer
 * reader queue and WAL folding, abort it when its caller or the Hub stops, and
 * release its snapshot handle without waiting for the next piece. */
function coordinatedAccountUse(
  databasePath: string,
  use: ReturnType<typeof accountUseOperations>,
  admitted: ReturnType<typeof readerQueue>,
  foldLog: () => Promise<void>,
  stopped: AbortSignal,
) {
  const readers = new Set<Database>();
  const activeReads = new Set<Promise<unknown>>();
  const readSnapshot = async (
    nowMs: number,
    signal?: AbortSignal,
  ): Promise<AccountUse> => {
    const ended = signal ? AbortSignal.any([stopped, signal]) : stopped;
    const leave = await admitted(ended);
    try {
      await foldLog();
      ended.throwIfAborted();
      using reader = new Database(databasePath, {
        readonly: true,
        strict: true,
        safeIntegers: true,
      });
      readers.add(reader);
      const release = () => reader.close();
      ended.addEventListener("abort", release, { once: true });
      keepStatements(reader);
      const pieces = use.accountUsePieces(
        nowMs,
        observedQueries(drizzle(reader)),
      );
      try {
        for (;;) {
          ended.throwIfAborted();
          const piece = pieces.next();
          if (piece.done) return piece.value;
          await setImmediate();
        }
      } finally {
        ended.removeEventListener("abort", release);
        readers.delete(reader);
        pieces.return(undefined as never);
      }
    } finally {
      leave();
    }
  };
  return {
    readAccountUse(nowMs: number, signal?: AbortSignal): Promise<AccountUse> {
      const current = readSnapshot(nowMs, signal);
      activeReads.add(current);
      return current.finally(() => {
        activeReads.delete(current);
      });
    },
    closeActive() {
      for (const reader of readers) reader.close();
    },
    async waitForIdle() {
      await Promise.allSettled(activeReads);
    },
  };
}

type Writer = {
  mutate: Parameters<typeof viewerRead>[1];
  keepDerived: Parameters<typeof viewerRead>[2];
  foldLog: () => Promise<void>;
  stop: () => Promise<void>;
  [Symbol.dispose]: () => void;
};

/** Recovered storage admits Health and ordinary viewer reads through one queue. */
export function recoveredReaders(
  databasePath: string,
  read: Queries,
  writer: Writer,
  contact: RepairContact,
) {
  const presence = repairPresence(contact);
  const stopReaders = new AbortController();
  const admitted = readerQueue();
  const readViewer = viewerRead(
    databasePath,
    writer.mutate,
    writer.keepDerived,
    writer.foldLog,
    presence,
    admitted,
  );
  const use = accountUseOperations(read);
  const { readAccountUse, closeActive, waitForIdle } = coordinatedAccountUse(
    databasePath,
    use,
    admitted,
    writer.foldLog,
    stopReaders.signal,
  );
  const abort = () => {
    stopReaders.abort();
    closeActive();
  };
  return {
    readViewer,
    feed: feedOperations(read, writer.keepDerived, presence.changedHosts),
    serves: presence.serves,
    accountUse: { accountUse: use.accountUse, readAccountUse },
    abort,
    async stop() {
      stopReaders.abort();
      await writer.stop();
      closeActive();
      await waitForIdle();
    },
    [Symbol.dispose]() {
      abort();
      writer[Symbol.dispose]();
    },
  };
}
