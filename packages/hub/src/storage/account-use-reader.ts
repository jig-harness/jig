import { Database } from "bun:sqlite";
import { setImmediate } from "node:timers/promises";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type AccountUse, accountUseOperations } from "./account-use.ts";
import type { Queries } from "./connection.ts";
import { observedQueries } from "./observed-queries.ts";
import { keepStatements } from "./statements.ts";
import { readerQueue, viewerRead } from "./viewer-read.ts";

/** Run a Health slot-use read on a short-lived snapshot sharing the viewer
 * reader queue and WAL folding, and abort it cleanly on Hub shutdown. */
function coordinatedAccountUse(
  databasePath: string,
  use: ReturnType<typeof accountUseOperations>,
  admitted: ReturnType<typeof readerQueue>,
  foldLog: () => Promise<void>,
  signal: AbortSignal,
) {
  let activeReader: Database | undefined;
  const activeReads = new Set<Promise<unknown>>();
  const readSnapshot = async (nowMs: number): Promise<AccountUse> => {
    const leave = await admitted(signal);
    try {
      await foldLog();
      signal.throwIfAborted();
      using reader = new Database(databasePath, {
        readonly: true,
        strict: true,
        safeIntegers: true,
      });
      activeReader = reader;
      keepStatements(reader);
      const pieces = use.accountUsePieces(
        nowMs,
        observedQueries(drizzle(reader)),
      );
      try {
        for (;;) {
          signal.throwIfAborted();
          const piece = pieces.next();
          if (piece.done) return piece.value;
          await setImmediate();
        }
      } finally {
        pieces.return(undefined as never);
      }
    } finally {
      activeReader = undefined;
      leave();
    }
  };
  return {
    readAccountUse(nowMs: number): Promise<AccountUse> {
      const current = readSnapshot(nowMs);
      activeReads.add(current);
      return current.finally(() => {
        activeReads.delete(current);
      });
    },
    closeActive() {
      activeReader?.close();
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
) {
  const stopReaders = new AbortController();
  const admitted = readerQueue();
  const readViewer = viewerRead(
    databasePath,
    writer.mutate,
    writer.keepDerived,
    writer.foldLog,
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
