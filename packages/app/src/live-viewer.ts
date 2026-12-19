import type {
  FeedReceiptGetRequest,
  FeedThreadGetRequest,
  HostCapacityRequest,
  PageInfo,
  ViewerChangesRequest,
  ViewerHelloReply,
  WorkListRequest,
} from "@jig/protocol/contract";
import type { BrowserCalls } from "@jig/protocol/bindings/browser";
import {
  currentApproval,
  mergeDeadline,
  ServerClock,
} from "./merge-evidence.ts";
import {
  diagnostic,
  diagnosticDetail,
  ViewerError,
  type ViewerProtocol,
} from "./protocol.ts";
import {
  BatchAssembly,
  type CommittedView,
  SnapshotAssembly,
} from "./viewer-state.ts";

type Authority = ViewerHelloReply["payload"];
type Phase = "connecting" | "catching-up" | "live" | "offline" | "unavailable";
type DataRoute =
  | "work.list"
  | "work.show"
  | "host.capacity"
  | "receipt.get"
  | "thread.get";
type ScopeStamp = Pick<
  Authority,
  "grantRevision" | "grantExpiresAtMs" | "serverTimeMs"
> &
  Partial<Pick<Authority, "scopeDigest">>;

const lostAuthority = new Set([
  "unauthorized",
  "token-revoked",
  "credential-revoked",
  "credential-suspended",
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
// Bound every snapshot read by pages and elapsed time.
const snapshotPages = 20;
const snapshotMs = 30_000;

function hasHealth(capabilities: readonly string[]): boolean {
  return capabilities.some(
    (name) => name === "health.read" || name === "fleet.read",
  );
}

export interface LiveState {
  readonly authority: Authority | undefined;
  readonly view: CommittedView | undefined;
  readonly phase: Phase;
  readonly problem: string | undefined;
  /** Privacy-safe failure detail retained for operators, not the status text. */
  readonly diagnostic: string | undefined;
  readonly now: number;
  readonly scopeEpoch: number;
  readonly dataVersion: number;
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
  #phase: Phase = "connecting";
  #problem: string | undefined;
  #diagnostic: string | undefined;
  #scopeEpoch = 0;
  #dataVersion = 0;
  #retryUntilLocal = 0;
  #healthSeq = 0;
  #healthVersion = 0;
  #pendingHealth:
    | { health: CommittedView["health"]; streamSeq: number }
    | undefined;
  #loop: AbortController | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(protocol: ViewerProtocol, clock = new ServerClock()) {
    this.#protocol = protocol;
    this.#clock = clock;
  }

  get state(): LiveState {
    const now = this.#clock.now();
    const expired = this.#authority !== undefined && now >= this.#grantUntil;
    return {
      authority: expired ? undefined : this.#authority,
      view: expired ? undefined : this.#view,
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
    this.#emit();
  }

  reauthenticate(problem?: string): void {
    this.#forget();
    if (this.#loop) this.#begin(problem);
    else this.#emit();
  }

  dispose(): void {
    this.#loop?.abort();
    this.#loop = undefined;
    clearTimeout(this.#timer);
    this.#listeners.clear();
    this.#forget();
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

  #assertRetryReady(): void {
    if (this.capacityFrom > this.state.now)
      throw new ViewerError("rate-limited");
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
      const result = await this.#readSnapshot(["health"], authority, active);
      if (!this.#view) return;
      if (this.#phase === "live")
        this.#commitHealth(result.health, result.streamSeq);
      else if (
        this.#phase === "catching-up" &&
        result.streamSeq >= this.#healthSeq
      )
        this.#pendingHealth = {
          health: result.health,
          streamSeq: result.streamSeq,
        };
    } catch (error) {
      this.#recordRefusal(error);
      if (this.#authorityLost(error, active, scopeEpoch))
        this.reauthenticate(diagnostic(error, "Hub authorization changed."));
      throw error;
    }
  }

  async #readSnapshot(
    views: ("work" | "merge" | "health")[],
    authority: Authority,
    signal: AbortSignal,
  ): Promise<CommittedView> {
    const pages = new SnapshotAssembly();
    const scopeEpoch = this.#scopeEpoch;
    const deadline = this.#clock.mark() + snapshotMs;
    let cursor: string | undefined;
    for (let page = 0; page < snapshotPages; page += 1) {
      if (this.#clock.mark() > deadline)
        throw new ViewerError("snapshot-sequence");
      const sent = this.#clock.mark();
      const reply = await this.#protocol.read(
        "viewer.snapshot",
        {
          views,
          limit: 50,
          ...(cursor === undefined ? {} : { pageCursor: cursor }),
        },
        authority.capabilities,
        signal,
      );
      signal.throwIfAborted();
      if (scopeEpoch !== this.#scopeEpoch) throw new ViewerError("superseded");
      this.#checkStamp(reply.payload, reply.meta?.serverTimeMs, sent);
      const result = pages.add(reply.payload);
      if (typeof result !== "string") return result;
      cursor = result;
    }
    throw new ViewerError("snapshot-sequence");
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

  async show(workId: string, signal: AbortSignal) {
    const result = await this.#query("work.show", { workId }, signal);
    if (result.row.workId !== workId) throw new ViewerError("not-found");
    return result;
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

  async #query<N extends DataRoute>(
    kind: N,
    payload: BrowserCalls[N]["request"]["payload"],
    signal: AbortSignal,
  ) {
    const { authority, phase, scopeEpoch, view } = this.state;
    const connection = this.#loop;
    // Host capacity carries no work rows, so a feed update leaves it usable.
    const alone = kind === "host.capacity";
    const readable = (at: Phase) =>
      at === "live" || (alone && at === "catching-up");
    if (!authority || !readable(phase) || !connection)
      throw new ViewerError("offline");
    const sent = this.#clock.mark();
    const active = AbortSignal.any([signal, connection.signal]);
    try {
      const reply = await this.#protocol.read(
        kind,
        payload,
        authority.capabilities,
        active,
      );
      active.throwIfAborted();
      if (scopeEpoch !== this.#scopeEpoch) throw new ViewerError("superseded");
      this.#checkStamp(reply.payload, reply.meta?.serverTimeMs, sent);
      this.#emit();
      const rowsMoved = !alone && view?.rows !== this.#view?.rows;
      if (rowsMoved || !readable(this.#phase)) {
        throw new ViewerError("superseded");
      }
      return reply.payload as Exclude<
        BrowserCalls[N]["reply"],
        { kind: "error" }
      >["payload"];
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

  #forget(): void {
    const hadAuthority = this.#authority || this.#view;
    this.#authority = undefined;
    this.#view = undefined;
    this.#healthSeq = 0;
    this.#healthVersion += 1;
    this.#pendingHealth = undefined;
    this.#clock.clear();
    this.#grantUntil = 0;
    if (hadAuthority) {
      this.#scopeEpoch += 1;
      this.#dataVersion += 1;
    }
  }

  #begin(problem?: string): void {
    this.#loop?.abort();
    const connection = new AbortController();
    this.#loop = connection;
    this.#phase = "connecting";
    this.#problem = problem;
    this.#diagnostic = undefined;
    this.#emit();
    void this.#follow(connection.signal).catch((error: unknown) => {
      if (connection.signal.aborted) return;
      this.setActive(false);
      reportError(error);
    });
  }

  async #follow(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      try {
        await this.#consume(signal, () => {
          failures = 0;
        });
      } catch (error) {
        if (signal.aborted) return;
        this.#recordRefusal(error);
        this.#disconnected(error);
        failures += 1;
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

  async #consume(signal: AbortSignal, onCommit: () => void): Promise<void> {
    const authority = await this.#hello(signal);
    const capabilities = authority.capabilities;
    if (!this.#view) {
      const snapshot = await this.#snapshot(authority, signal);
      signal.throwIfAborted();
      this.#commitSnapshot(snapshot);
    }
    let caughtUp = false;
    while (!signal.aborted) {
      const previous = this.#view;
      if (!previous) throw new ViewerError("cursor-expired");
      const healthVersion = this.#healthVersion;
      const started = this.#clock.mark();
      const next = await this.#batch(previous, capabilities, caughtUp, signal);
      signal.throwIfAborted();
      const merged = this.#mergeFeed(next, previous, healthVersion);
      const dataChanged = this.#changed(merged);
      caughtUp ||= !dataChanged;
      this.#commit(merged, caughtUp);
      onCommit();
      if (caughtUp && !dataChanged && this.#clock.mark() - started < 250) {
        await pause(250, signal);
      }
    }
  }

  async #hello(signal: AbortSignal): Promise<Authority> {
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
    const views: ("work" | "merge" | "health")[] = ["work", "merge"];
    if (hasHealth(authority.capabilities)) {
      views.push("health");
    }
    return this.#readSnapshot(views, authority, signal);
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
    if (!authority || stamp.grantRevision < authority.grantRevision)
      throw new ViewerError("superseded");
    if (
      stamp.grantRevision !== authority.grantRevision ||
      (stamp.scopeDigest !== undefined &&
        stamp.scopeDigest !== authority.scopeDigest)
    ) {
      throw new ViewerError("grant-changed");
    }
    this.#clock.observe(Math.max(metaTime ?? 0, stamp.serverTimeMs), sent);
    this.#grantUntil = Math.min(this.#grantUntil, stamp.grantExpiresAtMs);
    if (this.#clock.now() >= this.#grantUntil)
      throw new ViewerError("grant-stale");
  }

  #changed(view: CommittedView): boolean {
    return (
      !this.#view ||
      view.rows !== this.#view.rows ||
      view.inbox !== this.#view.inbox ||
      view.health !== this.#view.health
    );
  }

  #commitSnapshot(view: CommittedView): void {
    this.#healthSeq = view.streamSeq;
    this.#healthVersion += 1;
    if (this.#changed(view)) this.#dataVersion += 1;
    this.#view = view;
    this.#phase = "catching-up";
    this.#emit();
  }

  #mergeFeed(
    next: CommittedView,
    base: CommittedView,
    healthVersion: number,
  ): CommittedView {
    const current = this.#view;
    const delta = next.health !== base.health;
    let health = next.health;
    let healthSeq = this.#healthSeq;
    if (current) {
      if (!delta) {
        health = current.health;
      } else if (this.#healthVersion !== healthVersion) {
        if (next.streamSeq >= this.#healthSeq) healthSeq = next.streamSeq;
        else health = current.health;
      } else {
        healthSeq = next.streamSeq;
      }
    } else if (delta) {
      healthSeq = next.streamSeq;
    }
    this.#healthSeq = healthSeq;
    return { ...next, health };
  }

  #commit(view: CommittedView, live: boolean): void {
    let next = view;
    if (live) {
      const pending = this.#pendingHealth;
      this.#pendingHealth = undefined;
      if (pending && pending.streamSeq >= this.#healthSeq) {
        next = { ...view, health: pending.health };
        this.#healthSeq = pending.streamSeq;
      }
    } else if (
      this.#pendingHealth &&
      this.#pendingHealth.streamSeq < this.#healthSeq
    ) {
      this.#pendingHealth = undefined;
    }
    if (next.health !== this.#view?.health) this.#healthVersion += 1;
    if (this.#changed(next)) this.#dataVersion += 1;
    this.#view = next;
    this.#phase = live ? "live" : "catching-up";
    this.#emit();
  }

  #commitHealth(health: CommittedView["health"], streamSeq: number): void {
    const current = this.#view;
    if (!current) return;
    this.#pendingHealth = undefined;
    this.#healthSeq = streamSeq;
    this.#healthVersion += 1;
    const view = { ...current, health };
    if (this.#changed(view)) this.#dataVersion += 1;
    this.#view = view;
    this.#emit();
  }

  #disconnected(error: unknown): void {
    const code = error instanceof ViewerError ? error.code : "";
    const unavailable =
      lostAuthority.has(code) ||
      code === "outside-scope" ||
      code === "version-incompatible";
    if (unavailable) this.#forget();
    if (lostCursor.has(code)) {
      this.#view = undefined;
      this.#healthSeq = 0;
      this.#pendingHealth = undefined;
      this.#dataVersion += 1;
    }
    this.#phase = unavailable ? "unavailable" : "offline";
    this.#problem = diagnostic(
      error,
      unavailable ? "Hub access unavailable." : "Hub connection interrupted.",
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
