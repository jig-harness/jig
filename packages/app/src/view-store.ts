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
import { iconStillKnown } from "./icon-keep.ts";
import { type KeptWork, readKeptWork } from "./kept-work.ts";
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
  readonly work?: KeptWork | undefined;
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
  /** The sign-in on this browser that the list belongs to. */
  readonly signIn: string;
  readonly scope: KeptScope;
  readonly cursor: string;
  readonly activeWork?: boolean;
  readonly streamSeq: number;
  readonly rowCount: number;
  readonly inbox: readonly ViewerInboxItem[];
  readonly health: ViewerHealthSummary;
  /** The icons shown, each the Hub no longer names with when it last did
   * (`withKnownIcons`); one without a time is the Hub's own. */
  readonly repoIcons?: readonly (
    | readonly [string, string]
    | readonly [string, string, number]
  )[];
  readonly work?: KeptWork | undefined;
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
  /** Removes the list, and leaves what else the browser keeps. */
  dropList(): Promise<void>;
  /** Removes all that the browser keeps for this person. */
  clear(): Promise<void>;
  /** Runs `task` while no other page of this origin writes. */
  exclusive<T>(task: () => Promise<T>): Promise<T>;
}

/** Bump when what a head or row means changes; the contract checks the rest.
 * 3: the Hub sends agents' questions. A cursor from before counts them as sent,
 * so a list kept then is read anew once. */
const KEPT_FORMAT = 3;
/** Rows one write step carries. */
const CHUNK = 250;
/** Changes one step applies in place; more are written as a new generation. */
const IN_PLACE = 500;
/** A list is written at most this often while it changes. */
const WRITE_MS = 10_000;
/** A removal that takes longer counts as refused: a page the browser froze
 * may hold the lock, and a sign-out must not wait for it. */
const CLEAR_MS = 10_000;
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

/** Whether two maps hold the same entries, absent matching only absent. */
const sameMap = <K, V>(
  a: ReadonlyMap<K, V> | undefined,
  b: ReadonlyMap<K, V> | undefined,
): boolean => {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [key, value] of a) if (b.get(key) !== value) return false;
  return true;
};

/** Whether `kept` shows what `last` showed, so nothing is to be written. */
const sameKept = (last: Written | KeptView | undefined, kept: KeptView) =>
  last?.work === kept.work &&
  last?.view.cursor === kept.view.cursor &&
  last.view.rows === kept.view.rows &&
  sameMap(last.view.repoIcons, kept.view.repoIcons) &&
  sameMap(last.view.repoIconsAt, kept.view.repoIconsAt);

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

/** One kept icon, or undefined when it is malformed or carried for a day. */
function keptIcon(
  entry: unknown,
  now: number,
): readonly [string, string, number?] | undefined {
  if (!Array.isArray(entry)) return undefined;
  const [repoId, uri, named] = entry as unknown[];
  if (typeof repoId !== "string" || !isRepoIconDataUrl(uri)) return undefined;
  if (named === undefined) return [repoId, uri];
  const fresh =
    Number.isSafeInteger(named) && iconStillKnown(Number(named), now);
  return fresh ? [repoId, uri, Number(named)] : undefined;
}

/** The kept icons: the Hub's own, and those it last named within a day. */
function icons(head: KeptHead, now: number) {
  if (!Array.isArray(head.repoIcons)) return undefined;
  const repoIcons = new Map<string, string>();
  const repoIconsAt = new Map<string, number>();
  for (const [repoId, uri, at] of head.repoIcons
    .map((entry) => keptIcon(entry, now))
    .filter((icon) => icon !== undefined)) {
    repoIcons.set(repoId, uri);
    if (at !== undefined) repoIconsAt.set(repoId, at);
  }
  return { repoIcons, ...(repoIconsAt.size > 0 ? { repoIconsAt } : {}) };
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
  const kept = icons(head, now);
  return {
    scope: head.scope,
    view: {
      cursor: head.cursor,
      ...(head.activeWork === true ? { activeWork: true } : {}),
      streamSeq: head.streamSeq,
      rows: sorted,
      inbox: new Map(head.inbox.map((item) => [item.inboxId, item])),
      health: head.health,
      ...kept,
    },
    work: readKeptWork(head.work, head.scope, now),
    confirmedAtMs: head.confirmedAtMs,
    serverTimeMs: head.serverTimeMs,
  };
}

/** The icons, a carried one with its time in whole milliseconds as a head
 * holds them. */
function keptIcons(view: CommittedView): NonNullable<KeptHead["repoIcons"]> {
  return [...(view.repoIcons ?? [])].map(([repoId, uri]) => {
    const at = view.repoIconsAt?.get(repoId);
    return at === undefined
      ? ([repoId, uri] as const)
      : ([repoId, uri, Math.floor(at)] as const);
  });
}

function headOf(
  kept: KeptView,
  signIn: string,
  gen: string,
  writer: string,
): KeptHead {
  const { view } = kept;
  return {
    format: KEPT_FORMAT,
    gen,
    writer,
    signIn,
    scope: {
      instanceId: kept.scope.instanceId,
      principalId: kept.scope.principalId,
      grantRevision: kept.scope.grantRevision,
      scopeDigest: kept.scope.scopeDigest,
      grantExpiresAtMs: kept.scope.grantExpiresAtMs,
    },
    cursor: view.cursor,
    ...(view.activeWork ? { activeWork: true } : {}),
    streamSeq: view.streamSeq,
    rowCount: view.rows.size,
    inbox: [...view.inbox.values()],
    health: view.health,
    ...(view.repoIcons ? { repoIcons: keptIcons(view) } : {}),
    ...(kept.work ? { work: kept.work } : {}),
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
  readonly work: KeptWork | undefined;
  readonly gen: string;
  readonly scope: KeptScope;
  readonly view: CommittedView;
}

export interface ViewStoreOptions {
  /** The sign-in whose list this page may keep and show, if any. It is asked
   * again after every wait: a sign-out in any tab ends it. */
  readonly signIn?: () => string | undefined;
  /** Called when the browser will not remove the list: from then on the
   * device keeps and shows none. */
  readonly refuse?: () => void;
  readonly writeMs?: number;
  readonly clearMs?: number;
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
  readonly #signIn: () => string | undefined;
  readonly #refuse: () => void;
  readonly #writeMs: number;
  readonly #clearMs: number;
  readonly #now: () => number;
  readonly #writer = randomId();
  #written: Written | undefined;
  /** The newest view handed to a write that has not ended yet. */
  #queued: KeptView | undefined;
  #pending: KeptView | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #queue: Promise<void> = Promise.resolve();
  #broken = false;

  constructor(
    records: KeptRecords | undefined,
    options: ViewStoreOptions = {},
  ) {
    this.#records = records;
    this.#signIn = options.signIn ?? (() => "");
    this.#refuse = options.refuse ?? (() => undefined);
    this.#writeMs = options.writeMs ?? WRITE_MS;
    this.#clearMs = options.clearMs ?? CLEAR_MS;
    this.#now = options.now ?? deviceNow;
  }

  /** The list kept here, if it may be shown. One that may not is removed. */
  async load(): Promise<KeptView | undefined> {
    const records = this.#records;
    if (!records || this.#signIn() === undefined) return undefined;
    try {
      const read = await records.read();
      // Another tab may have signed out while this one read.
      const signIn = this.#signIn();
      if (!read || signIn === undefined) return undefined;
      // A sign-out marks its end before it can remove the list: a page that
      // writes may hold the lock. So a list of another sign-in is not shown.
      const kept =
        read.head.signIn === signIn
          ? keptView(read.head, read.rows, this.#now())
          : undefined;
      // A list that is only too old says nothing of a question's lost press.
      if (!kept) {
        const isOwn = read.head.signIn === signIn;
        void this.#remove(isOwn ? "dropList" : "clear").catch(() => undefined);
      }
      return kept;
    } catch (error) {
      void error;
      return undefined;
    }
  }

  /** Remembers the newest confirmed list; it is written within a few seconds. */
  keep(kept: KeptView): void {
    if (!this.#records || this.#broken || this.#signIn() === undefined) return;
    // A write under way may end with another view than the one written.
    if (sameKept(this.#pending ?? this.#queued ?? this.#written, kept)) return;
    this.#pending = kept;
    this.#timer ??= setTimeout(() => void this.flush(), this.#writeMs);
  }

  /** Writes what waits now, for a page that is about to be hidden. */
  flush(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const kept = this.#pending;
    this.#pending = undefined;
    if (kept) {
      this.#queued = kept;
      this.#queue = this.#queue.then(async () => {
        await this.#write(kept);
        if (this.#queued === kept) this.#queued = undefined;
      });
    }
    return this.#queue;
  }

  /** Removes the kept list, after any write already under way. Fails when the
   * browser would not remove it. */
  clear(): Promise<void> {
    return this.#remove("clear");
  }

  #remove(what: "clear" | "dropList"): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#pending = undefined;
    this.#queued = undefined;
    this.#written = undefined;
    const records = this.#records;
    if (!records) return Promise.resolve();
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("blocked")), this.#clearMs);
    });
    const removed = this.#queue.then(() =>
      records.exclusive(() => records[what]()),
    );
    const cleared = Promise.race([removed, late])
      .finally(() => clearTimeout(timer))
      .catch((error: unknown) => {
        this.#refuse();
        throw error;
      });
    this.#queue = cleared.catch(() => undefined);
    return cleared;
  }

  async #write(kept: KeptView): Promise<void> {
    const records = this.#records;
    if (!records || this.#broken) return;
    try {
      await records.exclusive(async () => {
        // Another tab may have ended keeping while this one waited.
        const signIn = this.#signIn();
        if (signIn === undefined) return;
        if (await this.#inPlace(records, kept, signIn)) return;
        await this.#whole(records, kept, signIn);
      });
    } catch (error) {
      // A full disk or a database the browser closed: work without it.
      void error;
      this.#broken = true;
      this.#written = undefined;
      await records.dropList().catch(() => this.#refuse());
    }
  }

  /** A few changes to the generation this page wrote, in one step. */
  async #inPlace(
    records: KeptRecords,
    kept: KeptView,
    signIn: string,
  ): Promise<boolean> {
    const written = this.#written;
    if (!written || !sameScope(written.scope, kept.scope)) return false;
    const { put, remove } = changesSince(written.view.rows, kept.view.rows);
    if (put.length + remove.length > IN_PLACE) return false;
    const owner = { gen: written.gen, writer: this.#writer };
    const head = headOf(kept, signIn, written.gen, this.#writer);
    if (!(await records.apply(head, put, remove, owner))) return false;
    this.#written = {
      gen: written.gen,
      scope: kept.scope,
      view: kept.view,
      work: kept.work,
    };
    return true;
  }

  /** A new generation in steps of a few hundred rows; the head names it last. */
  async #whole(
    records: KeptRecords,
    kept: KeptView,
    signIn: string,
  ): Promise<void> {
    const gen = randomId();
    const rows = [...kept.view.rows.values()];
    for (let at = 0; at < rows.length; at += CHUNK)
      await records.stage(gen, rows.slice(at, at + CHUNK));
    await records.apply(headOf(kept, signIn, gen, this.#writer), [], []);
    this.#written = {
      gen,
      scope: kept.scope,
      view: kept.view,
      work: kept.work,
    };
    await records.sweep(gen);
  }
}
