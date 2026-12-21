import type {
  FeedReceiptGetRequest,
  FeedThreadGetRequest,
  HostCapacityRequest,
  PageInfo,
  ViewerChangesRequest,
  ViewerHelloReply,
  ViewerInboxItem,
  ViewerRowUpdate,
  ViewerSnapshotRequest,
  WorkListRequest,
} from "@jig/protocol/contract";
import type { PushSubscribeRequest } from "@jig/protocol/web-push";
import {
  currentApproval,
  mergeDeadline,
  ServerClock,
} from "./merge-evidence.ts";
import {
  diagnostic,
  diagnosticDetail,
  type Mutation,
  ViewerError,
  type ViewerCalls,
  ViewerRefusal,
  type ViewerProtocol,
} from "./protocol.ts";
import {
  BatchAssembly,
  type CommittedView,
  SnapshotAssembly,
} from "./viewer-state.ts";
import type { KeptScope, KeptView, ViewStore } from "./view-store.ts";
import { deviceNow } from "./wall-time.ts";

type Authority = ViewerHelloReply["payload"];
type Phase =
  | "connecting"
  | "catching-up"
  | "live"
  | "busy"
  | "offline"
  | "unavailable";
type DataRoute =
  | "work.list"
  | "work.show"
  | "merge.show"
  | "work.publication.show"
  | "host.capacity"
  | "receipt.get"
  | "thread.get";
type SessionRoute =
  | DataRoute
  | "viewer.snapshot"
  | "request.show"
  | "rollout.status"
  | "viewer.token.list"
  | "push.config"
  | Mutation;
type Answer<N extends SessionRoute> = Exclude<
  ViewerCalls[N]["reply"],
  { kind: "error" }
>["payload"];
type ScopeStamp = Partial<
  Pick<
    Authority,
    "serverTimeMs" | "grantRevision" | "grantExpiresAtMs" | "scopeDigest"
  >
>;
/** Pages one fresh Inbox read may take before the question counts as unread. */
const INBOX_PAGES_MAX = 10;

const lostAuthority = new Set([
  "unauthorized",
  "token-revoked",
  "credential-revoked",
  "credential-suspended",
  "csrf-failed",
  "grant-stale",
  "grant-changed",
  "instance-mismatch",
]);
const lostCursor = new Set([
  "cursor-expired",
  "cursor-invalid",
  "invalid-cursor",
  "snapshot-sequence",
  "feed-sequence",
]);
/** The Hub answered, and asked to be left alone for a while. */
const busyText: ReadonlyMap<string, string> = new Map([
  ["hub-busy", "The Hub is busy. Relay tries again by itself."],
  ["rate-limited", "The Hub asked Relay to wait. It tries again by itself."],
  ["recovery-paused", "The Hub is recovering. Relay tries again by itself."],
]);
// Health carries no rows, so a longer health snapshot is a fault in the reply.
const healthPages = 20;
/** The most rows the contract lets one snapshot page carry. The Hub counts
 * requests per person and minute, so small pages would spend that count on a
 * few page loads of a long history. */
const SNAPSHOT_ROWS = 200;
interface SnapshotLoad {
  readonly views: ViewerSnapshotRequest["payload"]["views"];
  readonly authority: Authority;
  readonly signal: AbortSignal;
  /** Whether a wait the Hub asks for in the middle of the load is waited out. */
  readonly resumable: boolean;
  /** Rows asked of each page, halved for a link that cannot carry them. */
  size: number;
  /** Refusals in a row that the load waited out. */
  waits: number;
}

/** What a failed snapshot page asks of its load, if anything but its end. */
function pageFailure(
  error: unknown,
  { signal, resumable, size }: SnapshotLoad,
  cursor: string | undefined,
): "wait" | "smaller" | undefined {
  if (signal.aborted) return undefined;
  const tooMuch =
    (error instanceof DOMException && error.name === "TimeoutError") ||
    (error instanceof ViewerError && error.code === "payload-too-large");
  if (tooMuch) return size > 1 ? "smaller" : undefined;
  const busy = error instanceof ViewerError && busyText.has(error.code);
  return busy && resumable && cursor !== undefined ? "wait" : undefined;
}
/** How often the plain list is read again where the Hub serves no feed. */
const LIST_MS = 5_000;
/** A session the Hub refuses again at once is not opened again at once. */
const SESSION_MS = 5_000;
/** How long the pages read of a snapshot are worth going on from. The Hub
 * keeps a copy of a long snapshot for 5 minutes from its first page. */
const STAGED_MS = 4 * 60_000;
/** A start waits at most this long for the list kept on this device. */
const RESTORE_MS = 2_000;
const noInbox: CommittedView["inbox"] = new Map();
const noHealth: CommittedView["health"] = {
  quarantineActive: false,
  activeHosts: 0,
  degradedSources: [],
  escalatedEffects: 0,
};

function hasHealth(capabilities: readonly string[]): boolean {
  return capabilities.some(
    (name) => name === "health.read" || name === "fleet.read",
  );
}

/** What the viewer keeps on the device and gives back at a start. */
export type ViewKeep = Pick<ViewStore, "load" | "keep" | "flush" | "clear">;

interface Staged {
  readonly scopeEpoch: number;
  readonly views: string;
  readonly pages: SnapshotAssembly;
  readonly cursor: string;
  readonly startedAtMs: number;
}

/** A kept row says nothing of whether it may merge now: its readiness is
 * spent until the Hub confirms the row again. */
function unconfirmed(row: ViewerRowUpdate): ViewerRowUpdate {
  return row.readinessExpiresAtMs == null
    ? row
    : { ...row, readinessExpiresAtMs: 0 };
}

function keptMatches(scope: KeptScope, authority: Authority): boolean {
  return (
    scope.instanceId === authority.instanceId &&
    scope.principalId === authority.principalId &&
    scope.grantRevision === authority.grantRevision &&
    scope.scopeDigest === authority.scopeDigest
  );
}

export interface LiveState {
  readonly authority: Authority | undefined;
  readonly view: CommittedView | undefined;
  /** The rows are the ones this device kept, and the Hub has not yet said
   * what changed since. */
  readonly kept?: boolean;
  /** Rows of a new snapshot read so far, while it is read. */
  readonly progress?:
    | { readonly received: number; readonly total: number | undefined }
    | undefined;
  /** When this browser last knew the rows to be the Hub's newest, by its own
   * clock, and whether they still are. A row nobody confirms may be history. */
  readonly confirmedAtMs: number | undefined;
  readonly current: boolean;
  readonly phase: Phase;
  readonly problem: string | undefined;
  /** Privacy-safe failure detail retained for operators, not the status text. */
  readonly diagnostic: string | undefined;
  readonly now: number;
  readonly scopeEpoch: number;
  readonly dataVersion: number;
}

/** Host capacity carries no work rows, so a feed update leaves it usable. */
function readable(kind: SessionRoute, phase: Phase): boolean {
  return (
    phase === "live" || (kind === "host.capacity" && phase === "catching-up")
  );
}

function scopeMatches(a: Authority, b: Authority): boolean {
  return (
    a.instanceId === b.instanceId &&
    a.principalId === b.principalId &&
    a.grantRevision === b.grantRevision &&
    a.scopeDigest === b.scopeDigest
  );
}

function checkPage(page: PageInfo, sentCursor: string | undefined): void {
  if (
    page.hasMore !== (page.nextCursor !== null) ||
    (page.nextCursor !== null && page.nextCursor === sentCursor)
  ) {
    throw new ViewerError("cursor-invalid");
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      signal.removeEventListener("abort", finish);
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

export class LiveViewer {
  readonly #protocol: ViewerProtocol;
  readonly #clock: ServerClock;
  readonly #listeners = new Set<(state: LiveState) => void>();
  #authority: Authority | undefined;
  #grantUntil = 0;
  #view: CommittedView | undefined;
  #confirmedAtMs: number | undefined;
  #current = false;
  /** The Hub can no longer say what changed since these rows. */
  #superseded = false;
  #sessionUntilLocal = 0;
  #phase: Phase = "connecting";
  #problem: string | undefined;
  #diagnostic: string | undefined;
  #scopeEpoch = 0;
  #dataVersion = 0;
  #retryUntilLocal = 0;
  /** The feed sequence the committed health summary describes. */
  #healthSeq = 0;
  #loop: AbortController | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #keep: ViewKeep | undefined;
  #restoring: Promise<void> | undefined;
  /** The kept list shown until the Hub confirms or replaces it. */
  #kept: KeptView | undefined;
  /** Kept rows as they were, beside the copies shown. */
  #originals:
    | {
        readonly shown: ReadonlyMap<string, ViewerRowUpdate>;
        readonly rows: ReadonlyMap<string, ViewerRowUpdate>;
      }
    | undefined;
  #staged: Staged | undefined;
  /** The rows shown are the first pages of a snapshot still being read. */
  #partial = false;
  #progress: LiveState["progress"];
  /** The person signed out here: nothing more is kept on the device. */
  #leaving = false;

  constructor(
    protocol: ViewerProtocol,
    clock = new ServerClock(),
    keep?: ViewKeep,
  ) {
    this.#protocol = protocol;
    this.#clock = clock;
    this.#keep = keep;
  }

  /** The Hub's time as the kept list last knew it, for a start before hello. */
  #keptNow(): number {
    const kept = this.#kept;
    if (!kept) return 0;
    return kept.serverTimeMs + Math.max(0, deviceNow() - kept.confirmedAtMs);
  }

  get state(): LiveState {
    const now = this.#clock.now() || this.#keptNow();
    const expired = this.#authority !== undefined && now >= this.#grantUntil;
    return {
      authority: expired ? undefined : this.#authority,
      view: expired ? undefined : this.#view,
      kept: this.#kept !== undefined,
      progress: this.#progress,
      confirmedAtMs: this.#confirmedAtMs,
      current: !expired && this.#current,
      phase: expired ? "connecting" : this.#phase,
      problem: this.#problem,
      diagnostic: this.#diagnostic,
      now,
      scopeEpoch: this.#scopeEpoch,
      dataVersion: this.#dataVersion,
    };
  }

  subscribe(listener: (state: LiveState) => void): () => void {
    this.#listeners.add(listener);
    listener(this.state);
    return () => this.#listeners.delete(listener);
  }

  setActive(active: boolean): void {
    if (active) {
      if (this.#loop && !this.#loop.signal.aborted) return;
      this.#begin();
      return;
    }
    this.#loop?.abort();
    this.#loop = undefined;
    this.#phase = "offline";
    this.#current = false;
    void this.#keep?.flush();
    this.#emit();
  }

  reauthenticate(problem?: string): void {
    this.#forget();
    if (this.#loop) {
      const now = this.#clock.mark();
      const wait = Math.max(0, this.#sessionUntilLocal - now);
      this.#sessionUntilLocal = now + wait + SESSION_MS;
      this.#begin(problem, wait);
    } else this.#emit();
  }

  dispose(): void {
    this.#loop?.abort();
    this.#loop = undefined;
    clearTimeout(this.#timer);
    this.#listeners.clear();
    void this.#keep?.flush();
    this.#forget(false);
  }

  /** Removes the list kept on this device. After a sign-out (`leaving`) this
   * page keeps none again. */
  forgetDevice(leaving = false): Promise<void> {
    this.#leaving ||= leaving;
    return this.#keep?.clear() ?? Promise.resolve();
  }

  async list(payload: WorkListRequest["payload"], signal: AbortSignal) {
    const page = await this.#query("work.list", payload, signal);
    checkPage(page.page, payload.pageCursor);
    return page;
  }

  /** When the Hub takes the next read, in the state's clock. Outlives any view. */
  get capacityFrom(): number {
    const remaining = this.#retryUntilLocal - this.#clock.mark();
    return remaining > 0 ? this.#clock.now() + remaining : 0;
  }

  #recordRefusal(error: unknown): void {
    if (!(error instanceof ViewerError) || !error.retryMs) return;
    this.#retryUntilLocal = Math.max(
      this.#retryUntilLocal,
      this.#clock.mark() + error.retryMs,
    );
  }

  /**
   * The Hub counts a person's reads together, so a wait it asked of one holds
   * them all. A change is still sent: the Hub decides it.
   */
  #assertRetryReady(): void {
    const remaining = this.#retryUntilLocal - this.#clock.mark();
    if (remaining > 0)
      throw new ViewerRefusal("rate-limited", undefined, remaining);
  }

  async capacity(payload: HostCapacityRequest["payload"], signal: AbortSignal) {
    this.#assertRetryReady();
    const page = await this.#query("host.capacity", payload, signal);
    checkPage(page.page, payload.pageCursor);
    return page;
  }

  /**
   * Reads the current health summary without restarting the feed, so a due
   * probe gets fresh evidence while the change poll is quiet.
   */
  async refreshHealth(signal: AbortSignal): Promise<void> {
    const { authority, phase, view } = this.state;
    const connection = this.#loop;
    if (!authority || phase !== "live" || !connection || !view)
      throw new ViewerError("offline");
    if (!hasHealth(authority.capabilities))
      throw new ViewerError("outside-scope");
    this.#assertRetryReady();
    const scopeEpoch = this.#scopeEpoch;
    const active = AbortSignal.any([signal, connection.signal]);
    try {
      const { health, streamSeq } = await this.#readSnapshot(
        ["health"],
        authority,
        active,
        healthPages,
      );
      // The feed may have committed a newer summary while this one was read.
      if (!this.#view || streamSeq < this.#healthSeq) return;
      this.#healthSeq = streamSeq;
      // An unfinished feed batch keeps its phase, so its rows stay unusable.
      this.#commit({ ...this.#view, health }, this.#phase);
    } catch (error) {
      this.#recordRefusal(error);
      if (this.#authorityLost(error, active, scopeEpoch))
        this.reauthenticate(diagnostic(error, "Hub authorization changed."));
      throw error;
    }
  }

  async #readSnapshot(
    views: ViewerSnapshotRequest["payload"]["views"],
    authority: Authority,
    signal: AbortSignal,
    pageLimit = Number.POSITIVE_INFINITY,
    resumable = false,
  ): Promise<CommittedView> {
    const key = views.join(",");
    const resumed = resumable ? this.#resumable(key) : undefined;
    const pages = resumed?.pages ?? new SnapshotAssembly();
    const startedAtMs = resumed?.startedAtMs ?? deviceNow();
    const scopeEpoch = this.#scopeEpoch;
    const load: SnapshotLoad = {
      views,
      authority,
      signal,
      resumable,
      size: SNAPSHOT_ROWS,
      waits: 0,
    };
    let cursor = resumed?.cursor;
    for (let page = 0; page < pageLimit; page += 1) {
      const { reply, sent } = await this.#snapshotPage(load, cursor);
      signal.throwIfAborted();
      if (scopeEpoch !== this.#scopeEpoch) throw new ViewerError("superseded");
      this.#checkStamp(reply.payload, reply.meta?.serverTimeMs, sent);
      const result = pages.add(reply.payload);
      if (typeof result !== "string") {
        if (resumable) this.#staged = undefined;
        return result;
      }
      cursor = result;
      if (resumable) {
        this.#staged = { scopeEpoch, views: key, pages, cursor, startedAtMs };
        this.#shown(pages, reply.payload.page.totalEstimate ?? undefined);
      }
    }
    throw new ViewerError("snapshot-sequence");
  }

  /** The pages already read of this snapshot, while the Hub still keeps it. */
  #resumable(views: string): Staged | undefined {
    const staged = this.#staged;
    const age = deviceNow() - (staged?.startedAtMs ?? 0);
    if (
      staged?.scopeEpoch === this.#scopeEpoch &&
      staged.views === views &&
      age >= 0 &&
      age < STAGED_MS
    )
      return staged;
    this.#staged = undefined;
    return undefined;
  }

  /** Shows how far a snapshot is, and its first pages where nothing else is
   * there to read: the kept list stays until the new one is whole. */
  #shown(pages: SnapshotAssembly, total: number | undefined): void {
    this.#progress = { received: pages.received, total };
    if (this.#view === undefined || this.#partial) {
      const sofar = pages.sofar();
      if (sofar) {
        this.#partial = true;
        this.#superseded = true;
        this.#view = sofar;
        this.#dataVersion += 1;
      }
    }
    this.#emit();
  }

  /**
   * One page of a snapshot. The Hub keeps the pages of one moment for minutes
   * and lets each page be of its own size, so a page is asked for again rather
   * than the whole load: after the wait the Hub asked for in its middle, and
   * in halves while it is too large or too slow for the link. Starting over
   * would spend the same budget, or meet the same limit, again and again.
   */
  async #snapshotPage(load: SnapshotLoad, cursor: string | undefined) {
    const { views, authority, signal } = load;
    while (true) {
      try {
        this.#assertRetryReady();
        const sent = this.#clock.mark();
        const reply = await this.#protocol.read(
          "viewer.snapshot",
          {
            views,
            limit: load.size,
            ...(cursor === undefined ? {} : { pageCursor: cursor }),
          },
          authority.capabilities,
          signal,
        );
        load.waits = 0;
        return { reply, sent };
      } catch (error) {
        const failure = pageFailure(error, load, cursor);
        if (!failure) throw error;
        if (failure === "smaller") {
          load.size = Math.floor(load.size / 2);
          continue;
        }
        this.#recordRefusal(error);
        this.#disconnected(error);
        // Without a wait named by the Hub, each refusal doubles the pause.
        const backoff = Math.min(20_000, 500 * 2 ** Math.min(load.waits, 6));
        load.waits += 1;
        const remaining = this.#retryUntilLocal - this.#clock.mark();
        await pause(Math.max(backoff, remaining), signal);
        this.#phase = "catching-up";
        this.#problem = undefined;
        this.#diagnostic = undefined;
        this.#emit();
      }
    }
  }

  #authorityLost(
    error: unknown,
    active: AbortSignal,
    scopeEpoch: number,
  ): boolean {
    return (
      !active.aborted &&
      scopeEpoch === this.#scopeEpoch &&
      error instanceof ViewerError &&
      lostAuthority.has(error.code)
    );
  }

  publication(workId: string, signal: AbortSignal) {
    return this.#call(
      "work.publication.show",
      { workId },
      signal,
      this.#authority?.csrfToken,
    );
  }

  async show(workId: string, signal: AbortSignal) {
    const result = await this.#query("work.show", { workId }, signal);
    if (result.row.workId !== workId) throw new ViewerError("not-found");
    return result;
  }

  merge(workId: string, signal: AbortSignal) {
    return this.#call("merge.show", { workIds: [workId] }, signal);
  }

  async thread(payload: FeedThreadGetRequest["payload"], signal: AbortSignal) {
    const item = await this.#query("thread.get", payload, signal);
    if (item.workId !== payload.workId || item.threadId !== payload.threadId) {
      throw new ViewerError("not-found");
    }
    return item;
  }

  async receipt(
    payload: FeedReceiptGetRequest["payload"],
    signal: AbortSignal,
  ) {
    const item = await this.#query("receipt.get", payload, signal);
    if (
      item.workId !== payload.workId ||
      item.receiptId !== payload.receiptId
    ) {
      throw new ViewerError("not-found");
    }
    return item;
  }

  /** The question as the Hub holds it now, read outside the feed. */
  async inboxItem(
    inboxId: string,
    repoId: string,
    signal: AbortSignal,
  ): Promise<ViewerInboxItem | undefined> {
    let cursor: string | undefined;
    for (let page = 0; page < INBOX_PAGES_MAX; page += 1) {
      const part = await this.#call(
        "viewer.snapshot",
        {
          views: ["inbox"],
          repoFilter: repoId,
          limit: 200,
          ...(cursor === undefined ? {} : { pageCursor: cursor }),
        },
        signal,
      );
      const item = part.inbox.find((entry) => entry.inboxId === inboxId);
      if (item) return item;
      if (part.page.nextCursor === null) return undefined;
      cursor = part.page.nextCursor;
    }
    throw new ViewerError("payload-too-large");
  }

  /** A change the Hub records. Repeat it only with the same idempotency key. */
  change<N extends Mutation>(
    kind: N,
    payload: ViewerCalls[N]["request"]["payload"],
    signal: AbortSignal,
    onHeaders?: (headers: Headers) => void,
  ): Promise<Answer<N>> {
    const csrfToken = this.#authority?.csrfToken;
    if (csrfToken === undefined)
      return Promise.reject(new ViewerRefusal("csrf-failed"));
    return this.#call(kind, payload, signal, csrfToken, onHeaders);
  }

  request(requestId: string, signal: AbortSignal) {
    return this.#call("request.show", { requestId }, signal);
  }

  rollout(signal: AbortSignal) {
    return this.#call("rollout.status", {}, signal);
  }

  tokens(pageCursor: string | undefined, signal: AbortSignal) {
    // The Hub asks for the synchronizer token on every token route.
    return this.#call(
      "viewer.token.list",
      { limit: 50, ...(pageCursor === undefined ? {} : { pageCursor }) },
      signal,
      this.#authority?.csrfToken,
    );
  }

  pushConfig(endpoint: string | undefined, signal: AbortSignal) {
    const csrfToken = this.#authority?.csrfToken;
    if (csrfToken === undefined)
      return Promise.reject(new ViewerRefusal("csrf-failed"));
    return this.#call(
      "push.config",
      endpoint === undefined ? {} : { endpoint },
      signal,
      csrfToken,
    );
  }

  pushSubscribe(payload: PushSubscribeRequest["payload"], signal: AbortSignal) {
    return this.change("push.subscribe", payload, signal);
  }

  pushUnsubscribe(
    selector: { readonly endpoint?: string; readonly subscriptionId?: string },
    signal: AbortSignal,
  ) {
    return this.change("push.unsubscribe", selector, signal);
  }

  async #query<N extends DataRoute>(
    kind: N,
    payload: ViewerCalls[N]["request"]["payload"],
    signal: AbortSignal,
  ): Promise<Answer<N>> {
    const { view } = this.state;
    const answer = await this.#call(kind, payload, signal);
    const rowsMoved =
      kind !== "host.capacity" && view?.rows !== this.#view?.rows;
    if (rowsMoved || !readable(kind, this.#phase))
      throw new ViewerError("superseded");
    return answer;
  }

  async #call<N extends SessionRoute>(
    kind: N,
    payload: ViewerCalls[N]["request"]["payload"],
    signal: AbortSignal,
    csrfToken?: string,
    onHeaders?: (headers: Headers) => void,
  ): Promise<Answer<N>> {
    const { authority, phase, scopeEpoch } = this.state;
    const connection = this.#loop;
    if (!authority || !readable(kind, phase) || !connection)
      throw new ViewerRefusal("offline");
    if (csrfToken === undefined) this.#assertRetryReady();
    const sent = this.#clock.mark();
    const active = AbortSignal.any([signal, connection.signal]);
    try {
      const reply = await this.#protocol.read(
        kind,
        payload,
        authority.capabilities,
        active,
        csrfToken,
        onHeaders,
      );
      active.throwIfAborted();
      if (scopeEpoch !== this.#scopeEpoch) throw new ViewerError("superseded");
      // A revoked token's reply carries neither a grant nor a time.
      const stamp = "serverTimeMs" in reply.payload ? reply.payload : {};
      const meta = "meta" in reply ? reply.meta : undefined;
      this.#checkStamp(stamp, meta?.serverTimeMs, sent);
      this.#emit();
      return reply.payload as Answer<N>;
    } catch (error) {
      this.#recordRefusal(error);
      if (
        !active.aborted &&
        scopeEpoch === this.#scopeEpoch &&
        error instanceof ViewerError &&
        lostAuthority.has(error.code)
      ) {
        this.reauthenticate(diagnostic(error, "Hub authorization changed."));
      }
      throw error;
    }
  }

  /** Forgets the person's rows here, and on the device unless `keep`. */
  #forget(drop = true): void {
    const hadAuthority = this.#authority || this.#view;
    if (drop) void this.#keep?.clear();
    this.#kept = undefined;
    this.#originals = undefined;
    this.#staged = undefined;
    this.#partial = false;
    this.#progress = undefined;
    this.#authority = undefined;
    this.#view = undefined;
    this.#confirmedAtMs = undefined;
    this.#current = false;
    this.#superseded = false;
    this.#healthSeq = 0;
    this.#clock.clear();
    this.#grantUntil = 0;
    if (hadAuthority) {
      this.#scopeEpoch += 1;
      this.#dataVersion += 1;
    }
  }

  #begin(problem?: string, waitMs = 0): void {
    this.#loop?.abort();
    const connection = new AbortController();
    this.#loop = connection;
    this.#phase = "connecting";
    this.#current = false;
    this.#problem = problem;
    this.#diagnostic = undefined;
    if (!this.#view && !this.#authority) this.#restoring ??= this.#restore();
    this.#emit();
    void this.#follow(connection.signal, waitMs).catch((error: unknown) => {
      if (connection.signal.aborted) return;
      this.setActive(false);
      reportError(error);
    });
  }

  async #follow(signal: AbortSignal, waitMs: number): Promise<void> {
    let failures = 0;
    let restarted = false;
    if (waitMs > 0) await pause(waitMs, signal);
    while (!signal.aborted) {
      try {
        await this.#consume(signal, () => {
          failures = 0;
          restarted = false;
        });
      } catch (error) {
        if (signal.aborted) return;
        this.#recordRefusal(error);
        // The Hub is there and only asks for a new start, so start at once. One
        // that asks again before it has served anything gets a pause.
        if (this.#restarts(error) && !restarted) {
          restarted = true;
          continue;
        }
        failures += 1;
        this.#disconnected(error);
        const delay = Math.min(20_000, 500 * 2 ** Math.min(failures - 1, 6));
        await pause(
          Math.max(
            delay * (0.5 + Math.random() / 2),
            error instanceof ViewerError ? (error.retryMs ?? 0) : 0,
          ),
          signal,
        );
      }
    }
  }

  /** Shows the list this device kept, once, before the Hub is asked. */
  async #restore(): Promise<void> {
    const kept = await Promise.race([
      this.#keep?.load().catch(() => undefined),
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), RESTORE_MS),
      ),
    ]);
    if (!kept || this.#view || this.#authority) return;
    const shown = new Map(
      [...kept.view.rows].map(([id, row]) => [id, unconfirmed(row)]),
    );
    this.#kept = kept;
    this.#originals = { shown, rows: kept.view.rows };
    this.#view = { ...kept.view, rows: shown };
    this.#healthSeq = kept.view.streamSeq;
    this.#confirmedAtMs = kept.confirmedAtMs;
    this.#current = false;
    this.#dataVersion += 1;
    this.#emit();
  }

  /** Once the Hub has said what changed, kept rows it did not send again are
   * as it holds them, readiness and all. */
  #trusted(view: CommittedView): CommittedView {
    const originals = this.#originals;
    this.#originals = undefined;
    this.#kept = undefined;
    if (!originals) return view;
    const rows = new Map<string, ViewerRowUpdate>();
    for (const [id, row] of view.rows) {
      const kept = originals.shown.get(id) === row && originals.rows.get(id);
      rows.set(id, kept || row);
    }
    return { ...view, rows };
  }

  /** Keeps the newest confirmed list on the device, for the next start. */
  #keepView(view: CommittedView): void {
    const authority = this.#authority;
    if (!this.#keep || this.#leaving || !authority || view.listed !== undefined)
      return;
    this.#keep.keep({
      scope: {
        instanceId: authority.instanceId,
        principalId: authority.principalId,
        grantRevision: authority.grantRevision,
        scopeDigest: authority.scopeDigest,
        grantExpiresAtMs: this.#grantUntil,
      },
      view,
      confirmedAtMs: this.#confirmedAtMs ?? deviceNow(),
      serverTimeMs: this.#clock.now(),
    });
  }

  /** Keeps the rows, as ones that nobody confirms, until a new snapshot. */
  #restarts(error: unknown): boolean {
    if (!(error instanceof ViewerError) || !lostCursor.has(error.code))
      return false;
    this.#staged = undefined;
    this.#superseded = true;
    this.#current = false;
    this.#phase = "catching-up";
    this.#emit();
    return true;
  }

  async #consume(signal: AbortSignal, onCommit: () => void): Promise<void> {
    const authority = await this.#hello(signal);
    const capabilities = authority.capabilities;
    if (!this.#view || this.#superseded || this.#view.listed !== undefined) {
      const snapshot = await this.#snapshot(authority, signal).catch(
        (error: unknown) => {
          // Without a route for it, the Hub answers as for any unknown path.
          if (error instanceof ViewerError && error.code === "not-found")
            return undefined;
          throw error;
        },
      );
      signal.throwIfAborted();
      if (!snapshot)
        return await this.#followList(capabilities, signal, onCommit);
      this.#healthSeq = snapshot.streamSeq;
      this.#superseded = false;
      this.#partial = false;
      this.#progress = undefined;
      this.#kept = undefined;
      this.#originals = undefined;
      // What changed since is still to come, so these rows are only as of now.
      this.#confirmedAtMs = deviceNow();
      this.#commit(snapshot, "catching-up");
    }
    let caughtUp = false;
    while (!signal.aborted) {
      const previous = this.#view;
      if (!previous) throw new ViewerError("cursor-expired");
      const started = this.#clock.mark();
      const next = await this.#batch(previous, capabilities, caughtUp, signal);
      signal.throwIfAborted();
      const merged = this.#mergeHealth(next, previous);
      const dataChanged = this.#changed(merged);
      caughtUp ||= !dataChanged;
      this.#commit(merged, caughtUp ? "live" : "catching-up", caughtUp);
      if (caughtUp) onCommit();
      if (caughtUp && !dataChanged && this.#clock.mark() - started < 250) {
        await pause(250, signal);
      }
    }
  }

  /** A Hub that serves no feed yet still lists its newest work. */
  async #followList(
    capabilities: readonly string[],
    signal: AbortSignal,
    onCommit: () => void,
  ): Promise<void> {
    let seen = "";
    while (!signal.aborted) {
      this.#assertRetryReady();
      const sent = this.#clock.mark();
      const reply = await this.#protocol.read(
        "work.list",
        { limit: 50 },
        capabilities,
        signal,
      );
      signal.throwIfAborted();
      this.#checkStamp(reply.payload, reply.meta?.serverTimeMs, sent);
      const { items, page } = reply.payload;
      const next = JSON.stringify(items);
      const rows =
        next === seen && this.#view
          ? this.#view.rows
          : new Map(items.map((row) => [row.workId, row]));
      seen = next;
      this.#commit(
        {
          cursor: "",
          streamSeq: page.watermarkRevision,
          rows,
          inbox: noInbox,
          health: noHealth,
          listed: page.totalEstimate ?? items.length,
        },
        "live",
        true,
      );
      onCommit();
      await pause(LIST_MS, signal);
    }
  }

  async #hello(signal: AbortSignal): Promise<Authority> {
    this.#assertRetryReady();
    const sent = this.#clock.mark();
    const reply = await this.#protocol.read(
      "viewer.hello",
      {
        clientKind: "browser",
        protocolVersions: [1],
      },
      [],
      signal,
    );
    signal.throwIfAborted();
    const next = reply.payload;
    await this.#restoring;
    signal.throwIfAborted();
    if (this.#kept && !keptMatches(this.#kept.scope, next)) this.#forget();
    if (this.#authority && !scopeMatches(this.#authority, next)) this.#forget();
    this.#authority = next;
    this.#grantUntil = next.grantExpiresAtMs;
    this.#checkStamp(next, reply.meta?.serverTimeMs, sent);
    if (!next.capabilities.includes("work.read"))
      throw new ViewerError("outside-scope");
    this.#phase = "catching-up";
    this.#problem = undefined;
    this.#diagnostic = undefined;
    this.#emit();
    return next;
  }

  async #snapshot(
    authority: Authority,
    signal: AbortSignal,
  ): Promise<CommittedView> {
    const views: ViewerSnapshotRequest["payload"]["views"] = [
      "work",
      "merge",
      "inbox",
    ];
    if (hasHealth(authority.capabilities)) {
      views.push("health");
    }
    return this.#readSnapshot(views, authority, signal, undefined, true);
  }

  async #batch(
    previous: CommittedView,
    capabilities: readonly string[],
    wait: boolean,
    signal: AbortSignal,
  ): Promise<CommittedView> {
    const parts = new BatchAssembly(previous);
    let payload: ViewerChangesRequest["payload"] = {
      cursor: previous.cursor,
      waitMs: wait ? 30_000 : 0,
    };
    while (true) {
      this.#assertRetryReady();
      const sent = this.#clock.mark();
      const reply = await this.#protocol.read(
        "viewer.changes",
        payload,
        capabilities,
        signal,
      );
      signal.throwIfAborted();
      this.#checkStamp(
        reply.payload,
        reply.meta?.serverTimeMs,
        payload.waitMs === 0 ? sent : undefined,
      );
      const part = reply.payload;
      if (
        part.scopeInvalidation &&
        part.scopeInvalidation.reason !== "cursor-expired"
      ) {
        throw new ViewerError("grant-changed");
      }
      if (part.reset || part.scopeInvalidation)
        throw new ViewerError("cursor-expired");
      const next = parts.add(part);
      if ("rows" in next) return next;
      this.#phase = "catching-up";
      this.#emit();
      payload = { cursor: previous.cursor, waitMs: 0, ...next };
    }
  }

  #checkStamp(
    stamp: ScopeStamp,
    metaTime: number | undefined,
    sent?: number,
  ): void {
    const authority = this.#authority;
    // A reply about a token carries no grant of its own.
    const revision = stamp.grantRevision ?? authority?.grantRevision;
    if (
      !authority ||
      revision === undefined ||
      revision < authority.grantRevision
    )
      throw new ViewerError("superseded");
    if (
      revision !== authority.grantRevision ||
      (stamp.scopeDigest !== undefined &&
        stamp.scopeDigest !== authority.scopeDigest)
    ) {
      throw new ViewerError("grant-changed");
    }
    const serverTime = Math.max(metaTime ?? 0, stamp.serverTimeMs ?? 0);
    if (serverTime > 0) this.#clock.observe(serverTime, sent);
    this.#grantUntil = Math.min(
      this.#grantUntil,
      stamp.grantExpiresAtMs ?? this.#grantUntil,
    );
    if (this.#clock.now() >= this.#grantUntil)
      throw new ViewerError("grant-stale");
  }

  #changed(view: CommittedView): boolean {
    return (
      !this.#view ||
      view.rows !== this.#view.rows ||
      view.inbox !== this.#view.inbox ||
      view.health !== this.#view.health ||
      view.repoIcons !== this.#view.repoIcons
    );
  }

  /** Keeps a health summary read while this batch was in flight, if newer. */
  #mergeHealth(next: CommittedView, base: CommittedView): CommittedView {
    if (next.health !== base.health && next.streamSeq > this.#healthSeq) {
      this.#healthSeq = next.streamSeq;
      return next;
    }
    return { ...next, health: this.#view?.health ?? next.health };
  }

  #commit(given: CommittedView, phase: Phase, confirmed = false): void {
    const view = confirmed ? this.#trusted(given) : given;
    if (this.#changed(view)) this.#dataVersion += 1;
    this.#view = view;
    if (confirmed) {
      this.#current = true;
      this.#confirmedAtMs = deviceNow();
      this.#keepView(view);
    }
    this.#phase = phase;
    this.#emit();
  }

  #disconnected(error: unknown): void {
    const code = error instanceof ViewerError ? error.code : "";
    const unavailable =
      lostAuthority.has(code) ||
      code === "outside-scope" ||
      code === "version-incompatible";
    if (unavailable) this.#forget();
    const busy = busyText.get(code);
    this.#current = false;
    this.#phase = unavailable ? "unavailable" : busy ? "busy" : "offline";
    this.#problem = diagnostic(
      error,
      busy ??
        (unavailable
          ? "Hub access unavailable."
          : "Hub connection interrupted."),
    );
    this.#diagnostic = diagnosticDetail(error);
    this.#emit();
  }

  #emit(): void {
    clearTimeout(this.#timer);
    const state = this.state;
    for (const listener of this.#listeners) {
      try {
        listener(state);
      } catch (error) {
        reportError(error);
      }
    }
    if (!this.#authority) return;
    let next = this.#grantUntil;
    for (const row of this.#view?.rows.values() ?? []) {
      const readiness = mergeDeadline(row);
      const approval = currentApproval(row)?.expiresAtMs;
      if (readiness !== undefined && readiness > state.now)
        next = Math.min(next, readiness);
      if (approval != null && approval > state.now)
        next = Math.min(next, approval);
    }
    this.#timer = setTimeout(
      () => {
        if (this.#clock.now() >= this.#grantUntil) this.reauthenticate();
        else this.#emit();
      },
      Math.min(2_147_483_647, Math.max(0, Math.ceil(next - state.now))),
    );
  }
}
