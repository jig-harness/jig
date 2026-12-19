import type {
  FeedReceiptGetRequest,
  FeedThreadGetRequest,
  ViewerChangesRequest,
  ViewerHelloReply,
  ViewerInboxItem,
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
  type Mutation,
  ViewerError,
  ViewerRefusal,
  type ViewerProtocol,
} from "./protocol.ts";
import {
  BatchAssembly,
  type CommittedView,
  SnapshotAssembly,
} from "./viewer-state.ts";

type Authority = ViewerHelloReply["payload"];
type Phase = "connecting" | "catching-up" | "live" | "offline" | "unavailable";
type DataRoute = "work.list" | "work.show" | "receipt.get" | "thread.get";
type SessionRoute =
  | DataRoute
  | "viewer.snapshot"
  | "request.show"
  | "viewer.token.list"
  | Mutation;
type Answer<N extends SessionRoute> = Exclude<
  BrowserCalls[N]["reply"],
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
    if (
      page.page.hasMore !== (page.page.nextCursor !== null) ||
      (page.page.nextCursor !== null &&
        page.page.nextCursor === payload.pageCursor)
    ) {
      throw new ViewerError("cursor-invalid");
    }
    return page;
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
    payload: BrowserCalls[N]["request"]["payload"],
    signal: AbortSignal,
  ): Promise<Answer<N>> {
    const csrfToken = this.#authority?.csrfToken;
    if (csrfToken === undefined)
      return Promise.reject(new ViewerRefusal("csrf-failed"));
    return this.#call(kind, payload, signal, csrfToken);
  }

  request(requestId: string, signal: AbortSignal) {
    return this.#call("request.show", { requestId }, signal);
  }

  tokens(pageCursor: string | undefined, signal: AbortSignal) {
    return this.#call(
      "viewer.token.list",
      { limit: 50, ...(pageCursor === undefined ? {} : { pageCursor }) },
      signal,
    );
  }

  async #query<N extends DataRoute>(
    kind: N,
    payload: BrowserCalls[N]["request"]["payload"],
    signal: AbortSignal,
  ): Promise<Answer<N>> {
    const { view } = this.state;
    const answer = await this.#call(kind, payload, signal);
    if (view?.rows !== this.#view?.rows || this.#phase !== "live") {
      throw new ViewerError("superseded");
    }
    return answer;
  }

  async #call<N extends SessionRoute>(
    kind: N,
    payload: BrowserCalls[N]["request"]["payload"],
    signal: AbortSignal,
    csrfToken?: string,
  ): Promise<Answer<N>> {
    const { authority, phase, scopeEpoch } = this.state;
    const connection = this.#loop;
    if (!authority || phase !== "live" || !connection)
      throw new ViewerRefusal("offline");
    const sent = this.#clock.mark();
    const active = AbortSignal.any([signal, connection.signal]);
    try {
      const reply = await this.#protocol.read(
        kind,
        payload,
        authority.capabilities,
        active,
        csrfToken,
      );
      active.throwIfAborted();
      if (scopeEpoch !== this.#scopeEpoch) throw new ViewerError("superseded");
      // A revoked token's reply carries neither a grant nor a time.
      const stamp = "serverTimeMs" in reply.payload ? reply.payload : {};
      this.#checkStamp(stamp, reply.meta?.serverTimeMs, sent);
      this.#emit();
      return reply.payload as Answer<N>;
    } catch (error) {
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
      this.#commit(snapshot, false);
    }
    let caughtUp = false;
    while (!signal.aborted) {
      const previous = this.#view;
      if (!previous) throw new ViewerError("cursor-expired");
      const started = this.#clock.mark();
      const next = await this.#batch(previous, capabilities, caughtUp, signal);
      signal.throwIfAborted();
      const dataChanged = this.#changed(next);
      caughtUp ||= !dataChanged;
      this.#commit(next, caughtUp);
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
    const pages = new SnapshotAssembly();
    const views: ("work" | "merge" | "inbox" | "health")[] = [
      "work",
      "merge",
      "inbox",
    ];
    if (
      authority.capabilities.some(
        (c) => c === "fleet.read" || c === "health.read",
      )
    ) {
      views.push("health");
    }
    let cursor: string | undefined;
    while (true) {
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
      this.#checkStamp(reply.payload, reply.meta?.serverTimeMs, sent);
      const result = pages.add(reply.payload);
      if (typeof result !== "string") return result;
      cursor = result;
    }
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
      view.health !== this.#view.health
    );
  }

  #commit(view: CommittedView, live: boolean): void {
    if (this.#changed(view)) this.#dataVersion += 1;
    this.#view = view;
    this.#phase = live ? "live" : "catching-up";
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
