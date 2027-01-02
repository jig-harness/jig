import { expect, jest, test } from "bun:test";
import { indexedRecords } from "../view-store-idb.ts";

const locks = {
  request: (_: string, task: () => Promise<unknown>) => task(),
} as unknown as LockManager;

/** A database whose connections a test can drop, as WebKit drops those of a
 * page in the background. */
function droppable() {
  const opened: { lost: boolean }[] = [];
  let cleared = 0;
  const store = {
    clear: () => {
      cleared += 1;
    },
  };
  const connect = () => {
    const connection = { lost: false };
    opened.push(connection);
    return {
      close: () => {
        connection.lost = true;
      },
      transaction() {
        if (connection.lost)
          throw new DOMException("Connection lost", "InvalidStateError");
        const tx = {
          objectStore: () => store,
          oncomplete: () => undefined,
        };
        queueMicrotask(() => tx.oncomplete());
        return tx;
      },
    };
  };
  const factory = {
    open() {
      const request = { result: connect(), onsuccess: () => undefined };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  } as unknown as IDBFactory;
  return { factory, opened, cleared: () => cleared };
}

test("a dropped connection is opened again, so the list can still be removed", async () => {
  const database = droppable();
  const records = indexedRecords(database.factory, locks);
  await records?.clear();
  for (const connection of database.opened) connection.lost = true;
  await records?.clear();
  expect(database.opened).toHaveLength(2);
  // Two stores, each time.
  expect(database.cleared()).toBe(4);
});

test("a database that never opens holds a start back for half a second at most", async () => {
  const factory = { open: () => ({}) } as unknown as IDBFactory;
  const started = performance.now();
  const outcome = await indexedRecords(factory, locks)
    ?.read()
    .catch((error: Error) => error.message);
  expect(outcome).toBe("blocked");
  expect(performance.now() - started).toBeLessThan(1_200);
});

test("a database that hangs holds a press back for five seconds at most", async () => {
  const database = {
    close: () => undefined,
    transaction: () => ({ objectStore: () => ({ get: () => ({}) }) }),
  };
  const factory = {
    open() {
      const request = { result: database, onsuccess: () => undefined };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  } as unknown as IDBFactory;
  let outcome = "waits";
  const settle = async () => {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  };
  jest.useFakeTimers();
  try {
    void indexedRecords(factory, locks)
      ?.editPresses((kept) => kept)
      .catch((error: Error) => {
        outcome = error.message;
      });
    // The database opens at once, and then never answers.
    await settle();
    jest.advanceTimersByTime(4_999);
    await settle();
    expect(outcome).toBe("waits");
    jest.advanceTimersByTime(1);
    await settle();
  } finally {
    jest.useRealTimers();
  }
  expect(outcome).toBe("blocked");
});
