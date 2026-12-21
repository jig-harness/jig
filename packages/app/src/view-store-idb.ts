// Scope: the browser's own database (IndexedDB) behind the kept list's steps.
// Each step is one transaction, so a page that ends in the middle of one
// leaves nothing of it behind.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { KeptHead, KeptRecords } from "./view-store.ts";

const DB_NAME = "jig-relay-view";
const DB_VERSION = 1;
const HEADS = "head";
const ROWS = "rows";
const HEAD_KEY = "view";
/** A database that does not open by then is treated as none. */
const OPEN_MS = 1_500;
/** A start waits less: one that hangs must not hold back the first list. */
const READ_OPEN_MS = 500;

function finished(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("aborted"));
    tx.onerror = () => reject(tx.error);
  });
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("blocked")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("blocked")), OPEN_MS);
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(HEADS)) db.createObjectStore(HEADS);
      if (!db.objectStoreNames.contains(ROWS)) db.createObjectStore(ROWS);
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      // A newer release asks for the database: give it up at once.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => {
      clearTimeout(timer);
      reject(request.error);
    };
  });
}

const genRange = (gen: string) => IDBKeyRange.bound([gen], [gen, []]);

/** Some browsers throw where a site may store nothing. */
function ownFactory(): IDBFactory | undefined {
  try {
    return globalThis.indexedDB;
  } catch (error) {
    void error;
    return undefined;
  }
}

/** The browser's own database, or undefined where it has none. */
export function indexedRecords(
  factory: IDBFactory | undefined = ownFactory(),
  locks: LockManager | undefined = globalThis.navigator?.locks,
): KeptRecords | undefined {
  // Without a lock across tabs, two could write at once: keep nothing.
  if (!factory || !locks) return undefined;
  let opened: Promise<IDBDatabase> | undefined;
  const db = () => {
    opened ??= openDatabase(factory);
    opened.catch(() => {
      opened = undefined;
    });
    return opened;
  };
  async function once(
    database: IDBDatabase,
    mode: IDBTransactionMode,
    work: (tx: IDBTransaction) => void,
  ): Promise<void> {
    const tx = database.transaction([HEADS, ROWS], mode);
    const end = finished(tx);
    work(tx);
    await end;
  }
  /** One transaction. A browser may drop an open connection, as WebKit does
   * for a page in the background, so a step that fails is tried once more on
   * a new one. Each step may be repeated. */
  async function step(
    mode: IDBTransactionMode,
    work: (tx: IDBTransaction) => void,
  ): Promise<void> {
    const connection = db();
    const database = await connection;
    try {
      await once(database, mode, work);
    } catch (error) {
      void error;
      database.close();
      if (opened === connection) opened = undefined;
      await once(await db(), mode, work);
    }
  }
  return {
    async read() {
      let head: KeptHead | undefined;
      let rows: ViewerRowUpdate[] = [];
      await within(db(), READ_OPEN_MS);
      await step("readonly", (tx) => {
        const asked = tx.objectStore(HEADS).get(HEAD_KEY);
        asked.onsuccess = () => {
          head = asked.result as KeptHead | undefined;
          if (!head || typeof head.gen !== "string") return;
          const all = tx.objectStore(ROWS).getAll(genRange(head.gen));
          all.onsuccess = () => {
            rows = all.result as ViewerRowUpdate[];
          };
        };
      });
      return head ? { head, rows } : undefined;
    },
    stage: (gen, rows) =>
      step("readwrite", (tx) => {
        const store = tx.objectStore(ROWS);
        for (const row of rows) store.put(row, [gen, row.workId]);
      }),
    async apply(head, put, remove, owner) {
      let applied = true;
      await step("readwrite", (tx) => {
        const heads = tx.objectStore(HEADS);
        const write = () => {
          const rows = tx.objectStore(ROWS);
          for (const id of remove) rows.delete([head.gen, id]);
          for (const row of put) rows.put(row, [head.gen, row.workId]);
          heads.put(head, HEAD_KEY);
        };
        if (!owner) return write();
        const asked = heads.get(HEAD_KEY);
        asked.onsuccess = () => {
          const current = asked.result as KeptHead | undefined;
          if (current?.gen === owner.gen && current.writer === owner.writer)
            write();
          else applied = false;
        };
      });
      return applied;
    },
    sweep: (gen) =>
      step("readwrite", (tx) => {
        const rows = tx.objectStore(ROWS);
        rows.delete(IDBKeyRange.upperBound([gen], true));
        rows.delete(IDBKeyRange.lowerBound([gen, []], true));
      }),
    clear: () =>
      step("readwrite", (tx) => {
        tx.objectStore(HEADS).clear();
        tx.objectStore(ROWS).clear();
      }),
    exclusive: (task) => locks.request(`${DB_NAME}-write`, task),
  };
}
