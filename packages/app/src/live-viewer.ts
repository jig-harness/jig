import type {
  FeedReceiptGetRequest,
  FeedThreadGetRequest,
  HostCapacityRequest,
  ViewerHelloReply,
  ViewerInboxItem,
  ViewerSnapshotRequest,
  WorkListRequest,
} from "@jig/protocol/contract";
import type { PushSubscribeRequest } from "@jig/protocol/web-push";
import { ServerClock } from "./merge-evidence.ts";
import {
  diagnostic,
  diagnosticDetail,
  type Mutation,
  type ViewerAnswer,
  Unreachable,
  ViewerError,
  type ViewerCalls,
  type ViewerDataRoute,
  type ViewerReadOptions,
  ViewerRefusal,
  type ViewerProtocol,
  type ViewerSessionRoute,
  type ViewerStatusRoute,
} from "./protocol.ts";
import { type CommittedView, SnapshotAssembly } from "./viewer-state.ts";
import {
  KeptStart,
  type Staged,
  stillStaged,
  type ViewKeep,
  type WorkAnswer,
} from "./kept-start.ts";
import {
  lostAuthority,
  endsCursor,
  type LiveState,
  type Phase,
  busyText,
  type SnapshotLoad,
  pageFailure,
  pageSmaller,
  pageAnswered,
  noInbox,
  noHealth,
  hasHealth,
  snapshotViews,
  fullPages,
  withActiveWork,
  scopeMatches,
  checkPage,
  pause,
  retryPause,
  ifServed,
  readable,
  type ScopeStamp,
  INBOX_PAGES_MAX,
  healthPages,
} from "./viewer-rules.ts";
import { AnswerAge, isFresh } from "./answer-age.ts";
import { type ChangeRequest, readViewerBatch } from "./viewer-batch.ts";
import { expiryDelay } from "./viewer-expiry.ts";
import { viewPositionHeader } from "./view-position.ts";
import { OpenWorkActions } from "./open-work-actions.ts";
import { parseServedRelayBuild, RELAY_BUILD_HEADER } from "./sw-policy.ts";
import { workReadOptions, type Positioned } from "./open-view.ts";
import { deviceNow } from "./wall-time.ts";

export type { LiveState };

type Authority = ViewerHelloReply["payload"];
/** How often the plain list is read again where the Hub serves no feed. */
const LIST_MS = 5_000;
/** A session the Hub refuses again at once is not opened again at once. */
const SESSION_MS = 5_000;

export class LiveViewer {
  readonly openWork = new OpenWorkActions(() => this.state);
  readonly #protocol: ViewerProtocol;
  readonly #clock: ServerClock;
  readonly #age = new AnswerAge();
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
  /** Whether hello named whose rows these are, or nothing answers to ask. */
  #scope: "unknown" | "confirmed" | "unreachable" = "unknown";
  #parallelWork = false;
  #problem: string | undefined;
  #diagnostic: string | undefined;
  #scopeEpoch = 0;
  #dataVersion = 0;
  #retryUntilLocal = 0;
  /** The feed sequence the committed health summary describes. */
  #healthSeq = 0;
  #loop: AbortController | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Ends the wait before the next try of a feed that failed. */
  #nudge = new AbortController();
  readonly #start: KeptStart;
  #restoring: Promise<void> | undefined;
  #staged: Staged | undefined;
  /** The rows shown are the first pages of a snapshot still being read. */
  #partial = false;
  #progress: LiveState["progress"];
  #relayBuild: string | undefined;

  constructor(
    protocol: ViewerProtocol,
    clock = new ServerClock(),
    keep?: ViewKeep,
  ) {
    this.#protocol = protocol;
    this.#clock = clock;
    this.#start = new KeptStart(keep);
  }

  get state(): LiveState {
    const now = this.#clock.now() || this.#start.now();
    const expired = this.#authority !== undefined && now >= this.#grantUntil;
    // Hello needs the rows and cursor, but nobody sees them until it answers.
    const withheld = !!this.#view && this.#scope === "unknown";
    const visible = !expired && !withheld;
    return {
      authority: expired ? undefined : this.#authority,
      view: visible ? this.#view : undefined,
      withheld,
      kept: this.#start.kept && !withheld,
      keptWork: visible ? this.#start.work : undefined,
      progress: this.#progress,
      confirmedAtMs: withheld ? undefined : this.#confirmedAtMs,
      current: !expired && this.#current,
      phase: expired ? "connecting" : this.#phase,
      parallelWork: this.#parallelWork,
      problem: this.#problem,
      diagnostic: this.#diagnostic,
      now,
      scopeEpoch: this.#scopeEpoch,
      dataVersion: this.#dataVersion,
      ...(this.#relayBuild ? { relayBuild: this.#relayBuild } : {}),
    };
  }

  subscribe(listener: (state: LiveState) => void): () => void {
    this.#listeners.add(listener);
    listener(this.state);
    return () => this.#listeners.delete(listener);
  }

  /** Follows the feed, or stops. Said again of a page that already follows it,
   * it tries at once instead of after the wait that follows a failure. */
  setActive(active: boolean, { offline = false } = {}): void {
    // Read the device view while hello is in flight, or show it offline.
    if (!this.#view && !this.#authority) this.#restoring ??= this.#restore();
    if (active) {
      if (this.#loop && !this.#loop.signal.aborted) this.#nudge.abort();
      else this.#begin();
      return;
    }
    if (this.#scope !== "confirmed")
      this.#scope = offline ? "unreachable" : "unknown";
    this.#loop?.abort();
    this.#loop = undefined;
    this.#phase = "offline";
    this.#current = false;
    this.#start.flush();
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
    this.#start.flush();
    this.#forget(false);
  }

  /** Removes the list kept on this device, and from the screen while the
   * Hub has not confirmed it. After a sign-out (`leaving`) none is kept. */
  forgetDevice(leaving = false): Promise<void> {
    const shown = this.#start.kept;
    const cleared = this.#start.forgetDevice(leaving);
    if (shown) {
      this.#forget(false);
      if (this.#loop) this.#begin();
      else this.#emit();
    }
    return cleared;
  }

  async list(payload: WorkListRequest["payload"], signal: AbortSignal) {
    const page = await this.#query("work.list", payload, signal);
    checkPage(page.page, payload.pageCursor);
    return page;
  }

  readonly keepWork = (answer: WorkAnswer) =>
    this.#start.keepWork(answer, this.state, this.#grantUntil);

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
        this.reauthenticate(diagnostic(error, "Jig authorization changed."));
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
      ...fullPages(),
      waits: 0,
    };
    let cursor = resumed?.cursor;
    for (let page = 0; page < pageLimit; page += 1) {
      const { reply, asked, current } = await this.#snapshotPage(load, cursor);
      signal.throwIfAborted();
      if (scopeEpoch !== this.#scopeEpoch) throw new ViewerError("superseded");
      this.#checkStamp(reply.payload, reply.meta?.serverTimeMs, asked.mark);
      const made = this.#age.date(reply.payload, asked);
      const result = pages.add(reply.payload, made, reply.viewPosition);
      if (typeof result !== "string") {
        if (resumable) this.#staged = undefined;
        return withActiveWork(result, {
          active: this.#protocol.activeWork,
          resumable,
          current,
          cursor,
        });
      }
      cursor = result;
      if (resumable) {
        this.#staged = { scopeEpoch, views: key, pages, cursor, startedAtMs };
        this.#shown(pages, reply.payload.page.totalEstimate ?? undefined);
      }
    }
    throw new ViewerError("snapshot-sequence");
  }

  #resumable(views: string): Staged | undefined {
    if (stillStaged(this.#staged, this.#scopeEpoch, views)) return this.#staged;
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
        const asked = this.#age.ask();
        const sentAt = this.#clock.mark();
        const { reply, current } = await this.#protocol.snapshot(
          {
            views,
            limit: load.size,
            ...(cursor === undefined ? {} : { pageCursor: cursor }),
          },
          authority.capabilities,
          signal,
        );
        const tookMs = this.#clock.mark() - sentAt;
        load.waits = 0;
        pageAnswered(load, tookMs);
        return { reply, asked, current };
      } catch (error) {
        const failure = pageFailure(error, load, cursor);
        if (!failure) throw error;
        if (failure === "smaller") {
          pageSmaller(load, error);
          continue;
        }
        this.#recordRefusal(error);
        this.#disconnected(error);
        load.waits += 1;
        const remaining = this.#retryUntilLocal - this.#clock.mark();
        await this.#pauseAfter(load.waits, remaining, signal);
        signal.throwIfAborted();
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
    return this.#call("work.publication.show", { workId }, signal, {
      csrfToken: this.#authority?.csrfToken,
    });
  }

  async show(workId: string, signal: AbortSignal) {
    const result = await this.#query("work.show", { workId }, signal);
    if (result.row.workId !== workId) throw new ViewerError("not-found");
    return result;
  }

  merge(workId: string, signal: AbortSignal, askMergeAgain = false) {
    return this.#call("merge.show", { workIds: [workId] }, signal, {
      askMergeAgain,
    });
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

  change<N extends Mutation>(
    kind: N,
    payload: ViewerCalls[N]["request"]["payload"],
    signal: AbortSignal,
    onHeaders?: (headers: Headers) => void,
  ): Promise<ViewerAnswer<N>> {
    const csrfToken = this.#authority?.csrfToken;
    if (csrfToken === undefined)
      return Promise.reject(new ViewerRefusal("csrf-failed"));
    return this.#call(kind, payload, signal, { csrfToken, onHeaders });
  }

  request(requestId: string, signal: AbortSignal) {
    return this.#call("request.show", { requestId }, signal);
  }

  status<N extends ViewerStatusRoute>(kind: N, signal: AbortSignal) {
    return this.#call(kind, {}, signal);
  }

  readonly healthTotals = (days: 7 | 14, signal: AbortSignal) =>
    this.#call("health.totals", { days }, signal);
  readonly healthStall = (signal: AbortSignal) =>
    this.#call("health.stall", {}, signal);
  readonly healthUse = (signal: AbortSignal) =>
    this.#call("health.use", {}, signal);

  healthDeliveries = (days: 7 | 14, signal: AbortSignal) =>
    this.#call("health.deliveries", { days }, signal);

  readonly workDiff = (workId: string, signal: AbortSignal) =>
    this.#call("work.diff", { workId }, signal);

  workRounds(workId: string, signal: AbortSignal) {
    return this.#call("work.rounds", { workId }, signal);
  }

  tokens(pageCursor: string | undefined, signal: AbortSignal) {
    // The Hub asks for the synchronizer token on every token route.
    return this.#call(
      "viewer.token.list",
      { limit: 50, ...(pageCursor === undefined ? {} : { pageCursor }) },
      signal,
      { csrfToken: this.#authority?.csrfToken },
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
      { csrfToken },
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

  async #query<N extends ViewerDataRoute>(
    kind: N,
    payload: ViewerCalls[N]["request"]["payload"],
    signal: AbortSignal,
  ) {
    const { view } = this.state;
    const options = workReadOptions(kind);
    const answer = await this.#call(kind, payload, signal, options);
    if (options.position && readable(kind, this.#phase, this.#parallelWork))
      return { ...answer, readPosition: options.position };
    const rowsMoved =
      kind !== "host.capacity" && view?.rows !== this.#view?.rows;
    if (rowsMoved || !readable(kind, this.#phase))
      throw new ViewerError("superseded");
    return answer as Positioned<ViewerAnswer<N>>;
  }

  async #call<N extends ViewerSessionRoute>(
    kind: N,
    payload: ViewerCalls[N]["request"]["payload"],
    signal: AbortSignal,
    { csrfToken, onHeaders, askMergeAgain }: ViewerReadOptions = {},
  ): Promise<ViewerAnswer<N>> {
    const { authority, scopeEpoch } = this.state;
    const connection = this.#loop;
    if (
      !authority ||
      !connection ||
      !this.openWork.readable(kind, this.#phase, this.#parallelWork, payload)
    )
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
        csrfToken ??
          (kind === "health.stall" ? authority.csrfToken : undefined),
        onHeaders,
        askMergeAgain,
      );
      active.throwIfAborted();
      if (scopeEpoch !== this.#scopeEpoch) throw new ViewerError("superseded");
      // A revoked token's reply carries neither a grant nor a time.
      const stamp = "serverTimeMs" in reply.payload ? reply.payload : {};
      const meta = "meta" in reply ? reply.meta : undefined;
      this.#checkStamp(stamp, meta?.serverTimeMs, sent);
      this.#emit();
      return reply.payload as ViewerAnswer<N>;
    } catch (error) {
      this.#recordRefusal(error);
      if (this.#authorityLost(error, active, scopeEpoch))
        this.reauthenticate(diagnostic(error, "Jig authorization changed."));
      throw error;
    }
  }

  /** Forgets the person's rows here, and on the device unless `keep`. */
  #forget(drop = true): void {
    const hadAuthority = this.#authority || this.#view;
    this.#start.forget(drop);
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
    this.#relayBuild = undefined;
    this.#parallelWork = false;
    if (hadAuthority) {
      this.#scopeEpoch += 1;
      this.#dataVersion += 1;
    }
  }

  #begin(problem?: string, waitMs = 0): void {
    this.#loop?.abort();
    const connection = new AbortController();
    this.#loop = connection;
    this.#scope = "unknown";
    this.#phase = "connecting";
    this.#current = false;
    this.#problem = problem;
    this.#diagnostic = undefined;
    this.#emit();
    void this.#follow(connection.signal, waitMs).catch((error: unknown) => {
      if (connection.signal.aborted) return;
      this.setActive(false);
      reportError(error);
    });
  }

  /** The wait after a failure, which a person who comes back cuts short. */
  #pauseAfter(failures: number, askedMs: number, signal: AbortSignal) {
    this.#nudge = new AbortController();
    return retryPause(failures, askedMs, signal, this.#nudge.signal);
  }

  async #follow(signal: AbortSignal, waitMs: number): Promise<void> {
    let failures = 0;
    let restarted = false;
    let reuseGrant = false;
    if (waitMs > 0) await pause(waitMs, signal);
    while (!signal.aborted) {
      try {
        await this.#consume(signal, reuseGrant, () => {
          failures = 0;
          restarted = false;
        });
        // Check the clock after the first old answer. If the feed stays
        // behind, retry it under the same grant until calibration is due.
        reuseGrant = this.#age.canReuseGrant(failures);
        await this.#pauseAfter(++failures, 0, signal);
      } catch (error) {
        if (signal.aborted) return;
        reuseGrant = false;
        this.#recordRefusal(error);
        // The Hub is there and only asks for a new start, so start at once. One
        // that asks again before it has served anything gets a pause.
        if (this.#restarts(error) && !restarted) {
          restarted = true;
          reuseGrant = this.#age.canReuseGrant(Number(this.#parallelWork));
          continue;
        }
        failures += 1;
        this.#disconnected(error);
        const asked = error instanceof ViewerError ? (error.retryMs ?? 0) : 0;
        await this.#pauseAfter(failures, asked, signal);
      }
    }
  }

  /** Loads the saved list once, so hello can check its scope before resuming. */
  async #restore(): Promise<void> {
    const kept = await this.#start.load();
    if (!kept || this.#view || this.#authority) return;
    this.#view = this.#start.adopt(kept, () => {
      // With hello answered, the grant the Hub named decides.
      if (this.#authority) return;
      this.#forget();
      this.#problem =
        "The saved sign-in has ended. Sign in at your access gateway.";
      this.#emit();
    });
    this.#healthSeq = kept.view.streamSeq;
    this.#confirmedAtMs = kept.confirmedAtMs;
    this.#current = false;
    this.#dataVersion += 1;
    this.#emit();
  }

  /** Keeps the rows, as ones that nobody confirms, until a new snapshot. */
  #restarts(error: unknown): boolean {
    if (!endsCursor(error, this.#start.kept && !!this.#authority)) return false;
    this.#staged = undefined;
    this.#superseded = true;
    this.#current = false;
    this.#phase = "catching-up";
    this.#emit();
    return true;
  }

  async #consume(
    signal: AbortSignal,
    reuseGrant: boolean,
    onCommit: () => void,
  ): Promise<void> {
    const authority = await this.#session(signal, reuseGrant);
    const capabilities = authority.capabilities;
    if (!this.#resumes && !(await this.#replace(authority, signal)))
      return await this.#followList(capabilities, signal, onCommit);
    // An old answer confirms nothing and leaves the next poll unheld.
    let fresh = this.#phase === "live";
    const opened = this.#clock.mark();
    while (!signal.aborted) {
      const previous = this.#view;
      if (!previous) throw new ViewerError("cursor-expired");
      const started = this.#clock.mark();
      const next = await readViewerBatch(
        previous,
        fresh,
        signal,
        (payload, deadline) =>
          this.#readChange(payload, capabilities, deadline),
      );
      signal.throwIfAborted();
      const merged = this.#mergeHealth(next, previous);
      const dataChanged = this.#changed(merged);
      fresh = this.#show(merged);
      if (!fresh) return;
      // One answer alone does not yet show a Hub that stopped starting over.
      if (!dataChanged || this.#clock.mark() - opened >= SESSION_MS) onCommit();
      if (!dataChanged && this.#clock.mark() - started < 250)
        await pause(250, signal);
    }
  }

  #show(view: CommittedView): boolean {
    const fresh = isFresh(view.madeAtMs ?? 0);
    this.#current = fresh;
    this.#commit(view, fresh ? "live" : "catching-up", fresh);
    return fresh;
  }

  get #resumes(): boolean {
    return (
      !!this.#view &&
      !this.#superseded &&
      this.#view.listed === undefined &&
      Boolean(this.#view.activeWork) === this.#protocol.activeWork
    );
  }

  async #replace(authority: Authority, signal: AbortSignal): Promise<boolean> {
    const snapshot = await ifServed(
      this.#readSnapshot(
        snapshotViews(authority.capabilities),
        authority,
        signal,
        undefined,
        true,
      ),
    );
    signal.throwIfAborted();
    if (!snapshot) return false;
    this.#healthSeq = snapshot.streamSeq;
    this.#superseded = false;
    this.#partial = false;
    this.#progress = undefined;
    this.#start.replaced();
    // What changed since is still to come: they are as of when they were made.
    this.#confirmedAtMs = snapshot.madeAtMs;
    if (snapshot.currentActiveWork) this.#show(snapshot);
    else this.#commit(snapshot, "catching-up");
    return true;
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
      const asked = this.#age.ask();
      const reply = await this.#protocol.read(
        "work.list",
        { limit: 50 },
        capabilities,
        signal,
      );
      signal.throwIfAborted();
      this.#checkStamp(reply.payload, reply.meta?.serverTimeMs, asked.mark);
      const { items, page } = reply.payload;
      const next = JSON.stringify(items);
      const rows =
        next === seen && this.#view
          ? this.#view.rows
          : new Map(items.map((row) => [row.workId, row]));
      seen = next;
      const fresh = this.#show({
        cursor: "",
        madeAtMs: this.#age.date(reply.payload, asked).madeAtMs,
        streamSeq: page.watermarkRevision,
        rows,
        inbox: noInbox,
        health: noHealth,
        listed: page.totalEstimate ?? items.length,
      });
      if (!fresh) return;
      onCommit();
      await pause(LIST_MS, signal);
    }
  }

  async #session(signal: AbortSignal, reuseGrant: boolean): Promise<Authority> {
    if (reuseGrant && this.#authority) return this.#authority;
    this.#assertRetryReady();
    // The gateway may sign in someone else between two sessions of one loop.
    if (this.#scope !== "unknown") {
      this.#scope = "unknown";
      this.#emit();
    }
    const asked = this.#age.ask();
    let relayBuild: string | undefined;
    let parallelWork = false;
    const reply = await this.#protocol.read(
      "viewer.hello",
      { clientKind: "browser", protocolVersions: [1] },
      [],
      signal,
      undefined,
      (h) => {
        relayBuild = parseServedRelayBuild(h.get(RELAY_BUILD_HEADER));
        parallelWork = h.get(viewPositionHeader) === "1";
      },
    );
    signal.throwIfAborted();
    const next = reply.payload;
    await this.#restoring;
    signal.throwIfAborted();
    if (!this.#start.matches(next)) this.#forget();
    if (this.#authority && !scopeMatches(this.#authority, next)) this.#forget();
    this.#authority = next;
    this.#relayBuild = relayBuild;
    this.#parallelWork = parallelWork;
    this.#grantUntil = next.grantExpiresAtMs;
    this.#checkStamp(next, reply.meta?.serverTimeMs, asked.mark);
    this.#age.restart(next, asked);
    if (!next.capabilities.includes("work.read"))
      throw new ViewerError("outside-scope");
    this.#scope = "confirmed";
    this.#phase = "catching-up";
    this.#problem = undefined;
    this.#diagnostic = undefined;
    this.#emit();
    return next;
  }

  async #readChange(
    payload: ChangeRequest,
    capabilities: readonly string[],
    signal: AbortSignal,
  ) {
    this.#assertRetryReady();
    const held = payload.waitMs !== 0;
    if (payload.batchId !== undefined) {
      this.#phase = "catching-up";
      this.#current = false;
      this.#emit();
    }
    const asked = this.#age.ask();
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
      held ? undefined : asked.mark,
    );
    return {
      part: { ...reply.payload, readPosition: reply.viewPosition },
      made: this.#age.date(reply.payload, asked, held),
    };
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
    const view = confirmed ? this.#start.trusted(given) : given;
    if (this.#changed(view)) this.#dataVersion += 1;
    this.#view = view;
    if (confirmed) {
      const at = deviceNow();
      this.#confirmedAtMs = Math.min(at, view.madeAtMs ?? at);
      this.#start.keep(
        view,
        this.#authority,
        this.#grantUntil,
        this.#confirmedAtMs,
        this.#clock.now() - at + this.#confirmedAtMs,
      );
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
    if (this.#scope === "unknown" && error instanceof Unreachable)
      this.#scope = "unreachable";
    const busy = busyText.get(code);
    this.#current = false;
    this.#phase = unavailable ? "unavailable" : busy ? "busy" : "offline";
    const notice = unavailable ? "Jig access unavailable." : "Can’t reach Jig.";
    this.#problem = diagnostic(
      error,
      code === "unauthorized"
        ? "Sign in at your access gateway."
        : (busy ?? notice),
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
    this.#timer = setTimeout(
      () => {
        if (this.#clock.now() >= this.#grantUntil) this.reauthenticate();
        else this.#emit();
      },
      expiryDelay(state.view?.rows.values() ?? [], this.#grantUntil, state.now),
    );
  }
}
