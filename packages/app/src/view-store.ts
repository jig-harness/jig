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
  ViewerHelloReply,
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

/** What of the grant decides which hosts and figures are shown. */
export type KeptReads = Pick<
  ViewerHelloReply["payload"],
  "capabilities" | "fleetScope"
>;

export interface KeptView {
  readonly scope: KeptScope;
  /** Absent in a list that an earlier release kept. */
  readonly reads?: KeptReads;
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
  readonly reads?: KeptReads;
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
const KEPT_FORMAT = 1;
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

const FLEET_SCOPES: Record<KeptReads["fleetScope"], true> = {
  none: true,
  owned: true,
  "team-scoped": true,
  all: true,
};

/** The kept reads, or undefined for any other shape, which shows no health. */
function readsOf({ reads }: KeptHead): KeptReads | undefined {
  if (!Array.isArray(reads?.capabilities)) return undefined;
  if (!reads.capabilities.every((name: unknown) => typeof name === "string"))
    return undefined;
  return typeof reads.fleetScope === "string" &&
    Object.hasOwn(FLEET_SCOPES, reads.fleetScope)
    ? reads
    : undefined;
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
  const reads = readsOf(head);
  return {
    scope: head.scope,
    ...(reads ? { reads } : {}),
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
    ...(kept.reads ? { reads: kept.reads } : {}),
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
  readonly #allowed: () => boolean;
  readonly #refuse: () => void;
  readonly #writeMs: number;
  readonly #clearMs: number;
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
    this.#refuse = options.refuse ?? (() => undefined);
    this.#writeMs = options.writeMs ?? WRITE_MS;
    this.#clearMs = options.clearMs ?? CLEAR_MS;
    this.#now = options.now ?? deviceNow;
  }

  /** The list kept here, if it may be shown. One that may not is removed. */
  async load(): Promise<KeptView | undefined> {
    const records = this.#records;
    if (!records || !this.#allowed()) return undefined;
    try {
      const read = await records.read();
      // Another tab may have signed out while this one read.
      if (!read || !this.#allowed()) return undefined;
      const kept = keptView(read.head, read.rows, this.#now());
      if (!kept) await this.clear().catch(() => undefined);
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

  /** Removes the kept list, after any write already under way. Fails when the
   * browser would not remove it. */
  clear(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#pending = undefined;
    this.#written = undefined;
    const records = this.#records;
    if (!records) return Promise.resolve();
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("blocked")), this.#clearMs);
    });
    const removed = this.#queue.then(() =>
      records.exclusive(() => records.clear()),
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
    if (!records || this.#broken || !this.#allowed()) return;
    try {
      await records.exclusive(async () => {
        // Another tab may have ended keeping while this one waited.
        if (!this.#allowed()) return;
        if (await this.#inPlace(records, kept)) return;
        await this.#whole(records, kept);
      });
    } catch (error) {
      // A full disk or a database the browser closed: work without it.
      void error;
      this.#broken = true;
      this.#written = undefined;
      await records.clear().catch(() => this.#refuse());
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
