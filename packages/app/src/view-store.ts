// Scope: the last list this browser was shown, kept in its own database so a
// page that starts again shows it at once and asks the Hub only for what
// changed since. A kept list is only read: nothing in it is evidence for an
// act, and the Hub's next answer replaces it. It holds the rows, questions and
// health the list shows, its cursor and whose it is; no credential, token or
// thread.
import { readReply } from "@jig/protocol/binding-runtime";
import { browser } from "@jig/protocol/bindings/browser";
import type {
  ViewerHealthSummary,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { isRepoIconDataUrl } from "@jig/protocol/repo-icon";
import type { CommittedView } from "./viewer-state.ts";
import { deviceNow } from "./wall-time.ts";

/** Whose list it is. A list is shown again only to the same person, at the
 * same Hub, under the same grant. */
export interface KeptScope {
  readonly instanceId: string;
  readonly principalId: string;
  readonly grantRevision: number;
  readonly scopeDigest: string;
  readonly grantExpiresAtMs: number;
}

export interface KeptView {
  readonly scope: KeptScope;
  readonly view: CommittedView;
  /** When the Hub last confirmed these rows, by this device's clock. */
  readonly confirmedAtMs: number;
  /** The same moment by the Hub's clock. */
  readonly serverTimeMs: number;
}

/** What the database holds beside the rows: one record, written last. */
export interface KeptHead {
  readonly format: number;
  /** The rows' generation, and the page that wrote it. */
  readonly gen: string;
  readonly writer: string;
  readonly scope: KeptScope;
  readonly cursor: string;
  readonly streamSeq: number;
  readonly rowCount: number;
  readonly inbox: readonly ViewerInboxItem[];
  readonly health: ViewerHealthSummary;
  readonly repoIcons?: readonly (readonly [string, string])[];
  readonly confirmedAtMs: number;
  readonly serverTimeMs: number;
}

/** The database's steps. Each is one transaction, so a page that ends in the
 * middle leaves the last head with all of its rows. */
export interface KeptRecords {
  /** The head and its generation's rows, read together. */
  read(): Promise<
    { head: KeptHead; rows: readonly ViewerRowUpdate[] } | undefined
  >;
  /** Rows of a generation that no head names yet. */
  stage(gen: string, rows: readonly ViewerRowUpdate[]): Promise<void>;
  /** Changes to the head's own rows and the head. With `owner`, only while
   * the head is still that page's: false if another page wrote since. */
  apply(
    head: KeptHead,
    put: readonly ViewerRowUpdate[],
    remove: readonly string[],
    owner?: { readonly gen: string; readonly writer: string },
  ): Promise<boolean>;
  /** Removes the rows of every generation but `gen`. */
  sweep(gen: string): Promise<void>;
  clear(): Promise<void>;
  /** Runs `task` while no other page of this origin writes. */
  exclusive<T>(task: () => Promise<T>): Promise<T>;
}

/** Bump when what a head or row means changes; the contract checks the rest. */
export const KEPT_FORMAT = 1;
/** Rows one write step carries. */
const CHUNK = 250;
/** Changes one step applies in place; more are written as a new generation. */
const IN_PLACE = 500;
/** A list is written at most this often while it changes. */
const WRITE_MS = 10_000;
/** A list older than this is not shown. Safari removes it after 7 days of use
 * without a visit anyway, unless the page is installed. */
const MAX_AGE_MS = 7 * 86_400_000;
/** A device clock may be behind by this much and still be believed. */
const CLOCK_SLACK_MS = 5 * 60_000;
/** The contract's largest snapshot page, which kept rows are checked in. */
const PAGE = 200;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

const sameScope = (a: KeptScope, b: KeptScope) =>
  a.instanceId === b.instanceId &&
  a.principalId === b.principalId &&
  a.grantRevision === b.grantRevision &&
  a.scopeDigest === b.scopeDigest;

function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

function validScope(scope: unknown): scope is KeptScope {
  if (typeof scope !== "object" || scope === null) return false;
  const s = scope as Record<string, unknown>;
  return (
    typeof s.instanceId === "string" &&
    typeof s.principalId === "string" &&
    Number.isSafeInteger(s.grantRevision) &&
    typeof s.scopeDigest === "string" &&
    DIGEST.test(s.scopeDigest) &&
    Number.isSafeInteger(s.grantExpiresAtMs)
  );
}

function validHead(head: KeptHead, rows: readonly ViewerRowUpdate[]): boolean {
  return (
    head.format === KEPT_FORMAT &&
    validScope(head.scope) &&
    typeof head.cursor === "string" &&
    Number.isSafeInteger(head.streamSeq) &&
    head.rowCount === rows.length &&
    Array.isArray(head.inbox) &&
    Number.isSafeInteger(head.confirmedAtMs) &&
    Number.isSafeInteger(head.serverTimeMs)
  );
}

/** Whether the rows may still be shown: neither too old nor past the grant,
 * by a device clock that did not go back. */
function stillShown(head: KeptHead, now: number): boolean {
  const age = now - head.confirmedAtMs;
  if (age < -CLOCK_SLACK_MS || age > MAX_AGE_MS) return false;
  return head.serverTimeMs + Math.max(0, age) < head.scope.grantExpiresAtMs;
}

/** Checks the kept list as the contract checks a snapshot, page by page, so a
 * row shape another release wrote is refused rather than shown. */
function meetsContract(
  head: KeptHead,
  rows: readonly ViewerRowUpdate[],
): boolean {
  const pages = Math.max(
    1,
    Math.ceil(rows.length / PAGE),
    Math.ceil(head.inbox.length / PAGE),
  );
  for (let page = 0; page < pages; page += 1) {
    const at = page * PAGE;
    const payload = {
      cursor: head.cursor,
      page: {
        limit: PAGE,
        nextCursor: null,
        hasMore: false,
        watermarkRevision: 0,
        totalEstimate: null,
      },
      streamSeq: head.streamSeq,
      grantRevision: head.scope.grantRevision,
      grantExpiresAtMs: head.scope.grantExpiresAtMs,
      scopeDigest: head.scope.scopeDigest,
      serverTimeMs: head.serverTimeMs,
      rows: rows.slice(at, at + PAGE),
      inbox: head.inbox.slice(at, at + PAGE),
      health: head.health,
    };
    const message = {
      kind: "viewer.snapshot",
      v: 1,
      id: "kept",
      replyTo: "kept",
      payload,
    };
    if (!readReply(browser, "viewer.snapshot", JSON.stringify(message)).ok)
      return false;
  }
  return true;
}

/** The Hub's snapshot order: the newest change first, then the work ID. */
function newestFirst(a: ViewerRowUpdate, b: ViewerRowUpdate): number {
  return (
    b.updatedAtMs - a.updatedAtMs ||
    (a.workId < b.workId ? -1 : a.workId > b.workId ? 1 : 0)
  );
}

function icons(
  raw: KeptHead["repoIcons"],
): ReadonlyMap<string, string> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const kept = new Map<string, string>();
  for (const entry of raw) {
    if (!Array.isArray(entry)) continue;
    const [repoId, uri] = entry;
    if (typeof repoId === "string" && isRepoIconDataUrl(uri))
      kept.set(repoId, uri);
  }
  return kept;
}

/** The kept list as a view, or undefined when it may not be shown. */
export function keptView(
  head: KeptHead,
  rows: readonly ViewerRowUpdate[],
  now = deviceNow(),
): KeptView | undefined {
  if (!validHead(head, rows) || !stillShown(head, now)) return undefined;
  if (!meetsContract(head, rows)) return undefined;
  const sorted = new Map(
    [...rows].sort(newestFirst).map((row) => [row.workId, row]),
  );
  if (sorted.size !== rows.length) return undefined;
  const repoIcons = icons(head.repoIcons);
  return {
    scope: head.scope,
    view: {
      cursor: head.cursor,
      streamSeq: head.streamSeq,
      rows: sorted,
      inbox: new Map(head.inbox.map((item) => [item.inboxId, item])),
      health: head.health,
      ...(repoIcons ? { repoIcons } : {}),
    },
    confirmedAtMs: head.confirmedAtMs,
    serverTimeMs: head.serverTimeMs,
  };
}

function headOf(kept: KeptView, gen: string, writer: string): KeptHead {
  const { view } = kept;
  return {
    format: KEPT_FORMAT,
    gen,
    writer,
    scope: {
      instanceId: kept.scope.instanceId,
      principalId: kept.scope.principalId,
      grantRevision: kept.scope.grantRevision,
      scopeDigest: kept.scope.scopeDigest,
      grantExpiresAtMs: kept.scope.grantExpiresAtMs,
    },
    cursor: view.cursor,
    streamSeq: view.streamSeq,
    rowCount: view.rows.size,
    inbox: [...view.inbox.values()],
    health: view.health,
    ...(view.repoIcons ? { repoIcons: [...view.repoIcons] } : {}),
    // The page's clocks are fractional; a head holds whole milliseconds.
    confirmedAtMs: Math.floor(kept.confirmedAtMs),
    serverTimeMs: Math.floor(kept.serverTimeMs),
  };
}

/** Rows that differ from what was written, by identity: the viewer replaces
 * a row only when the Hub sent it again. */
function changesSince(
  written: ReadonlyMap<string, ViewerRowUpdate>,
  next: ReadonlyMap<string, ViewerRowUpdate>,
) {
  const put: ViewerRowUpdate[] = [];
  const remove: string[] = [];
  for (const [id, row] of next) if (written.get(id) !== row) put.push(row);
  for (const id of written.keys()) if (!next.has(id)) remove.push(id);
  return { put, remove };
}

interface Written {
  readonly gen: string;
  readonly scope: KeptScope;
  readonly view: CommittedView;
}

export interface ViewStoreOptions {
  /** Whether the person lets this device keep the list. */
  readonly allowed?: () => boolean;
  readonly writeMs?: number;
  readonly now?: () => number;
}

/**
 * Keeps the newest confirmed list, written at most every few seconds in
 * bounded steps, and gives it back once at a start. Any failure of the
 * database (private browsing, a full disk, a browser that removed it) leaves
 * the page working without it.
 */
export class ViewStore {
  readonly #records: KeptRecords | undefined;
  readonly #allowed: () => boolean;
  readonly #writeMs: number;
  readonly #now: () => number;
  readonly #writer = randomId();
  #written: Written | undefined;
  #pending: KeptView | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #queue: Promise<void> = Promise.resolve();
  #broken = false;

  constructor(
    records: KeptRecords | undefined,
    options: ViewStoreOptions = {},
  ) {
    this.#records = records;
    this.#allowed = options.allowed ?? (() => true);
    this.#writeMs = options.writeMs ?? WRITE_MS;
    this.#now = options.now ?? deviceNow;
  }

  /** The list kept here, if it may be shown. One that may not is removed. */
  async load(): Promise<KeptView | undefined> {
    const records = this.#records;
    if (!records || !this.#allowed()) return undefined;
    try {
      const read = await records.read();
      if (!read) return undefined;
      const kept = keptView(read.head, read.rows, this.#now());
      if (!kept) await this.clear();
      return kept;
    } catch (error) {
      void error;
      return undefined;
    }
  }

  /** Remembers the newest confirmed list; it is written within a few seconds. */
  keep(kept: KeptView): void {
    if (!this.#records || this.#broken || !this.#allowed()) return;
    const last = this.#pending ?? this.#written;
    if (
      last?.view === kept.view ||
      (last?.view.cursor === kept.view.cursor &&
        last.view.rows === kept.view.rows)
    )
      return;
    this.#pending = kept;
    this.#timer ??= setTimeout(() => void this.flush(), this.#writeMs);
  }

  /** Writes what waits now, for a page that is about to be hidden. */
  flush(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const kept = this.#pending;
    this.#pending = undefined;
    if (kept) this.#queue = this.#queue.then(() => this.#write(kept));
    return this.#queue;
  }

  /** Removes the kept list, after any write already under way. */
  clear(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#pending = undefined;
    this.#written = undefined;
    const records = this.#records;
    if (!records) return Promise.resolve();
    this.#queue = this.#queue.then(() =>
      records.exclusive(() => records.clear()).catch(() => undefined),
    );
    return this.#queue;
  }

  async #write(kept: KeptView): Promise<void> {
    const records = this.#records;
    if (!records || this.#broken || !this.#allowed()) return;
    try {
      await records.exclusive(async () => {
        if (await this.#inPlace(records, kept)) return;
        await this.#whole(records, kept);
      });
    } catch (error) {
      // A full disk or a database the browser closed: work without it.
      void error;
      this.#broken = true;
      this.#written = undefined;
      await records.clear().catch(() => undefined);
    }
  }

  /** A few changes to the generation this page wrote, in one step. */
  async #inPlace(records: KeptRecords, kept: KeptView): Promise<boolean> {
    const written = this.#written;
    if (!written || !sameScope(written.scope, kept.scope)) return false;
    const { put, remove } = changesSince(written.view.rows, kept.view.rows);
    if (put.length + remove.length > IN_PLACE) return false;
    const owner = { gen: written.gen, writer: this.#writer };
    const head = headOf(kept, written.gen, this.#writer);
    if (!(await records.apply(head, put, remove, owner))) return false;
    this.#written = { gen: written.gen, scope: kept.scope, view: kept.view };
    return true;
  }

  /** A new generation in steps of a few hundred rows; the head names it last. */
  async #whole(records: KeptRecords, kept: KeptView): Promise<void> {
    const gen = randomId();
    const rows = [...kept.view.rows.values()];
    for (let at = 0; at < rows.length; at += CHUNK)
      await records.stage(gen, rows.slice(at, at + CHUNK));
    await records.apply(headOf(kept, gen, this.#writer), [], []);
    this.#written = { gen, scope: kept.scope, view: kept.view };
    await records.sweep(gen);
  }
}

const DB_NAME = "jig-relay-view";
const DB_VERSION = 1;
const HEADS = "head";
const ROWS = "rows";
const HEAD_KEY = "view";
/** A database that does not open by then is treated as none. */
const OPEN_MS = 1_500;

function finished(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("aborted"));
    tx.onerror = () => reject(tx.error);
  });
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

/** The browser's own database, or undefined where it has none. */
export function indexedRecords(
  factory: IDBFactory | undefined = globalThis.indexedDB,
  locks: LockManager | undefined = globalThis.navigator?.locks,
): KeptRecords | undefined {
  if (!factory) return undefined;
  let opened: Promise<IDBDatabase> | undefined;
  const db = () => {
    opened ??= openDatabase(factory);
    opened.catch(() => {
      opened = undefined;
    });
    return opened;
  };
  async function step(
    mode: IDBTransactionMode,
    work: (tx: IDBTransaction) => void,
  ): Promise<void> {
    const tx = (await db()).transaction([HEADS, ROWS], mode);
    const end = finished(tx);
    work(tx);
    await end;
  }
  return {
    async read() {
      let head: KeptHead | undefined;
      let rows: ViewerRowUpdate[] = [];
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
    exclusive: (task) =>
      locks ? locks.request(`${DB_NAME}-write`, task) : task(),
  };
}
