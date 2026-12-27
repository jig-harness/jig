import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type PollClock, systemPollClock } from "./clock.ts";
import {
  type Checkpoint,
  type Cursor,
  loadCheckpoint,
  type Pending,
  type Refusal,
  saveCheckpoint,
  type Scan,
} from "./checkpoint.ts";
import {
  coverGap,
  coverScans,
  type Gap,
  type GapLog,
  type GapRepair,
  nextGap,
  recordGap,
  type RepairedBy,
} from "./gaps.ts";
import {
  attachPollFailure,
  type BatchRefusalCode,
  BatchRefused,
  bounded,
  checkRequest,
  type InventoryBoundary,
  type InventoryPayload,
  type IntakeTransport,
  type PollDiagnosticHandler,
  type PollFailure,
  PollStopped,
  type PollStatus,
  reportDiagnostic,
  sendRequest,
} from "./intake.ts";
import {
  inventoryPage,
  matchesScope,
  observationPage,
  type PollSource,
  type PollTarget,
  type ReadContext,
  readContext,
} from "./pages.ts";

export interface PollLimits {
  maxPages: number;
  pageItems: number;
  minReadIntervalMs: number;
  timeoutMs: number;
  maxSpend: number;
}

export interface PollOptions {
  target: PollTarget;
  checkpointPath: string;
  limits: PollLimits;
  source: PollSource;
  /** Send through the caller's governed, authenticated Hub transport. */
  send: IntakeTransport;
  /** Read only what is missing, then stop. An observation reader reads each
   * recorded gap again; an inventory reader scans the whole scope again. */
  repair?: boolean;
  signal?: AbortSignal;
  /** Clock for timestamps, pacing, and deadlines. Defaults to real time. */
  clock?: PollClock | undefined;
  /** Synchronous callback for private local diagnostics. */
  onDiagnostic?: PollDiagnosticHandler;
}

/** The newest repair, without the cursors of the range it read. */
export type PollRepair = Omit<GapRepair, "from" | "to">;

export interface PollResult {
  status: PollStatus;
  pages: number;
  reads: number;
  spend: number;
  /** The sync has not reached the source's end, or a gap is open. */
  incomplete: boolean;
  /** Recorded gaps that no acknowledged read has covered yet. */
  openGaps: number;
  /** Batches the Hub refused for good and this run dropped. */
  refused: number;
  lastAcknowledgedAtMs?: number;
  lastCompletedAtMs?: number;
  lastGapAtMs?: number;
  lastRepair?: PollRepair;
  /** The last dropped batch; its page position stays in the checkpoint. */
  lastRefusal?: { code: BatchRefusalCode; atMs: number };
}

/** The part of a page that is left once its request is settled. */
type SettledPage = Omit<Pending, "request">;

const active = new Set<string>();

function validLimits(limits: PollLimits, readCost: number): boolean {
  return (
    [
      limits.maxPages,
      limits.pageItems,
      limits.minReadIntervalMs,
      limits.timeoutMs,
      readCost,
    ].every((value) => Number.isSafeInteger(value) && value > 0) &&
    Number.isSafeInteger(limits.maxSpend) &&
    limits.maxSpend >= 0 &&
    limits.timeoutMs <= 2 ** 31 - 1
  );
}

function startScan({
  sourceInstanceId,
  scope,
  factFamily,
}: PollTarget): Pending {
  const id = crypto.randomUUID();
  return {
    request: {
      kind: "intake.inventory.start",
      v: 1,
      id,
      payload: { idempotencyKey: id, sourceInstanceId, scope, factFamily },
    },
    nextCursor: null,
    done: false,
    gap: false,
  };
}

function withoutScan(state: Checkpoint): Checkpoint {
  const next = { ...state, cursor: null };
  delete next.scan;
  delete next.pending;
  return next;
}

/** A scan has no pages to read again: a later one must see the whole scope. */
function missedScan(nowMs: number): Omit<Gap, "id"> {
  return {
    reason: "incomplete-scan",
    from: null,
    to: null,
    recordedAtMs: nowMs,
  };
}

function abandonedScan(state: Checkpoint, nowMs: number): Checkpoint {
  const gap = missedScan(nowMs);
  return {
    ...withoutScan(state),
    ...recordGap(state, gap),
    incomplete: true,
    lastGapAtMs: gap.recordedAtMs,
  };
}

/** What one page of the ordinary sync leaves recorded. Reading on, or sending
 * an earlier page again, clears nothing; a complete scan does. */
function syncedLog(
  { cursor, gaps, repairs }: Checkpoint,
  { nextCursor, done, gap }: SettledPage,
  { kind }: PollSource,
  by: RepairedBy,
  nowMs: number,
): GapLog {
  const log = { gaps, repairs };
  if (kind === "inventory") {
    if (gap) return recordGap(log, missedScan(nowMs));
    return done ? coverScans(log, by) : log;
  }
  if (!gap) return log;
  return recordGap(log, {
    reason: "missing-page",
    from: cursor,
    // A sync that stays where it was missed everything after it.
    to: nextCursor === cursor ? null : nextCursor,
    recordedAtMs: nowMs,
  });
}

function newestRepair({ repairs }: GapLog): PollRepair | undefined {
  const newest = repairs.at(-1);
  if (!newest) return undefined;
  const { from: _from, to: _to, ...repair } = newest;
  return repair;
}

function boundaryMatches(
  boundary: InventoryBoundary,
  target: PollTarget,
): boolean {
  const windowMs = boundary.expiresAtMs - boundary.issuedAtMs;
  return (
    boundary.sourceInstanceId === target.sourceInstanceId &&
    boundary.scope === target.scope &&
    windowMs > 0 &&
    windowMs <= 900_000
  );
}

function scanMatches(
  { scan, cursor }: Checkpoint,
  target: PollTarget,
  source: PollSource,
): boolean {
  if (!scan) return source.kind !== "inventory" || cursor === null;
  if (source.kind !== "inventory" || !boundaryMatches(scan.boundary, target))
    return false;

  const hasProgress = scan.pageSeq > 1;
  return [
    cursor !== null,
    scan.snapshotToken !== undefined,
    scan.consistencyMode !== undefined,
  ].every((present) => present === hasProgress);
}

function scanPageMatches(payload: InventoryPayload, scan: Scan): boolean {
  return (
    payload.scanBoundaryId === scan.boundary.scanBoundaryId &&
    payload.grantRevision === scan.boundary.grantRevision &&
    payload.pageSeq === scan.pageSeq &&
    payload.presentIds.length <= scan.boundary.maxPageItems &&
    (scan.snapshotToken === undefined ||
      payload.snapshotToken === scan.snapshotToken) &&
    (scan.consistencyMode === undefined ||
      payload.consistencyMode === scan.consistencyMode)
  );
}

function inventoryProgressMatches(
  { done, gap, nextCursor }: Pending,
  cursor: Cursor,
  { complete, pageSeq, totalPages }: InventoryPayload,
): boolean {
  if (done !== (nextCursor === null)) return false;
  if (!done && nextCursor === cursor) return false;
  if (!complete) return !done || gap;
  return done && !gap && totalPages === pageSeq;
}

function inventoryPendingMatches(
  pending: Pending,
  { scan, cursor }: Checkpoint,
  target: PollTarget,
): boolean {
  const { request } = pending;
  if (request.kind === "intake.inventory.start") {
    const { sourceInstanceId, scope, factFamily } = request.payload;
    return (
      scan === undefined &&
      sourceInstanceId === target.sourceInstanceId &&
      scope === target.scope &&
      factFamily === target.factFamily
    );
  }
  return (
    request.kind === "intake.inventory.submit" &&
    scan !== undefined &&
    scanPageMatches(request.payload, scan) &&
    inventoryProgressMatches(pending, cursor, request.payload)
  );
}

/** The cursor a saved page was read from: its gap's, or the sync's own. */
function readFrom({ cursor, gaps }: Checkpoint, { repairOf }: Pending) {
  if (repairOf === undefined) return { cursor };
  const gap = gaps.find(({ id }) => id === repairOf);
  return gap && { cursor: gap.from };
}

function checkpointMatches(
  state: Checkpoint,
  target: PollTarget,
  source: PollSource,
): boolean {
  if (!scanMatches(state, target, source)) return false;
  const { pending } = state;
  if (!pending) return true;
  const { request, nextCursor, repairOf } = pending;
  if (request.payload.idempotencyKey !== request.id) return false;
  if (source.kind === "inventory")
    return (
      repairOf === undefined && inventoryPendingMatches(pending, state, target)
    );
  const from = readFrom(state, pending);
  return (
    from !== undefined &&
    request.kind !== "intake.inventory.start" &&
    request.kind !== "intake.inventory.submit" &&
    nextCursor !== null &&
    nextCursor !== from.cursor &&
    matchesScope(request, target)
  );
}

function reportFailure(
  error: unknown,
  diagnostic: PollDiagnosticHandler | undefined,
): PollFailure {
  if (!(error instanceof PollStopped)) throw error;
  return {
    code: error.code,
    operation: error.operation,
    cause: error.cause,
    diagnosticErrors: reportDiagnostic(diagnostic, error),
  };
}

/** One bounded polling run. Each checkpoint belongs to a single source reader. */
export async function poll(options: PollOptions): Promise<PollResult> {
  const { limits, source } = options;
  const initial: PollResult = {
    status: "invalid-request",
    pages: 0,
    reads: 0,
    spend: 0,
    incomplete: false,
    openGaps: 0,
    refused: 0,
  };
  if (!validLimits(limits, source.readCost)) return initial;
  let path: string;
  try {
    const absolute = resolve(options.checkpointPath);
    path = join(realpathSync(dirname(absolute)), basename(absolute));
  } catch (cause) {
    const stopped = new PollStopped("checkpoint-unavailable", {
      operation: "checkpoint-open",
      cause,
    });
    const failure = reportFailure(stopped, options.onDiagnostic);
    return attachPollFailure({ ...initial, status: failure.code }, failure);
  }
  if (active.has(path)) return { ...initial, status: "local-contention" };
  active.add(path);
  const clock = options.clock ?? systemPollClock;
  const timer = clock.timeout(limits.timeoutMs);
  const deadlineAt = clock.monotonicMs() + limits.timeoutMs;
  const deadline = options.signal
    ? AbortSignal.any([timer.signal, options.signal])
    : timer.signal;
  try {
    return await pollPages(options, path, deadline, deadlineAt, clock);
  } catch (error) {
    const failure = reportFailure(error, options.onDiagnostic);
    return attachPollFailure({ ...initial, status: failure.code }, failure);
  } finally {
    timer.clear();
    active.delete(path);
  }
}

async function pollPages(
  { target, limits, source, send, repair, onDiagnostic }: PollOptions,
  path: string,
  deadline: AbortSignal,
  deadlineAt: number,
  clock: PollClock,
): Promise<PollResult> {
  const key = JSON.stringify([
    target.hubInstanceId,
    target.credentialId,
    target.sourceInstanceId,
    target.scope,
    target.factFamily,
    source.kind,
  ]);
  let state = loadCheckpoint(path, key, onDiagnostic);
  if (!checkpointMatches(state, target, source))
    throw new PollStopped("invalid-checkpoint", {
      operation: "checkpoint-validate",
      cause:
        "The stored page or scan does not match the checkpoint scope and position",
    });
  let pages = 0;
  let reads = 0;
  let spend = 0;
  let refused = 0;
  let refusalFailure: PollFailure | undefined;
  let lastReadElapsedMs: number | undefined;
  /** Gaps this run already read and the source could still not supply. */
  const unavailable = new Set<string>();

  function save(next: Checkpoint): void {
    saveCheckpoint(path, next, onDiagnostic);
    state = next;
  }

  function result(status: PollStatus): PollResult {
    const {
      lastAcknowledgedAtMs,
      lastCompletedAtMs,
      lastGapAtMs,
      lastRefusal,
    } = state;
    const lastRepair = newestRepair(state);
    return {
      status,
      pages,
      reads,
      spend,
      incomplete: state.incomplete || state.gaps.length > 0,
      openGaps: state.gaps.length,
      refused,
      ...(lastRefusal !== undefined
        ? { lastRefusal: { code: lastRefusal.code, atMs: lastRefusal.atMs } }
        : {}),
      ...(lastAcknowledgedAtMs !== undefined ? { lastAcknowledgedAtMs } : {}),
      ...(lastCompletedAtMs !== undefined ? { lastCompletedAtMs } : {}),
      ...(lastGapAtMs !== undefined ? { lastGapAtMs } : {}),
      ...(lastRepair ? { lastRepair } : {}),
    };
  }

  const dueGap = () => nextGap(state.gaps, unavailable);

  const whole = ({ incomplete, gaps }: Checkpoint) =>
    !incomplete && gaps.length === 0;

  /** Save what one page settled. The run goes on while it has something to
   * read, which in a repair run is another gap. */
  function finishPage(
    next: Checkpoint,
    { done, gap, repairOf }: SettledPage,
    refusal: Refusal | undefined,
  ): PollResult | undefined {
    const now = clock.wallMs();
    if (gap) next.lastGapAtMs = now;
    // A range read again says nothing about how far the sync has come.
    if (done && repairOf === undefined && whole(next))
      next.lastCompletedAtMs = now;
    if (refusal) next.lastRefusal = refusal;
    save(next);
    pages += 1;
    if (refusal) refused += 1;
    if (!done || (repair && dueGap())) return undefined;
    return result(whole(next) ? "complete" : "incomplete");
  }

  /** Settle one page the Hub acknowledged, refused for good, or had no need
   * of because it was empty. Only the page a gap was read for can clear it. */
  function settlePage(
    next: Checkpoint,
    page: SettledPage,
    refusal?: Refusal,
  ): PollResult | undefined {
    const now = clock.wallMs();
    const by = { repairedAtMs: now, repairedBy: target.credentialId };
    if (page.repairOf === undefined) {
      const log = syncedLog(next, page, source, by, now);
      // Reading the scope again in this run would only repeat the failed scan.
      if (source.kind === "inventory" && page.gap)
        for (const { id } of log.gaps) unavailable.add(id);
      const { nextCursor: cursor, done } = page;
      return finishPage(
        { ...next, ...log, cursor, incomplete: !done },
        page,
        refusal,
      );
    }
    const { log, missed } = coverGap(next, page.repairOf, page, by);
    if (missed !== undefined) unavailable.add(missed);
    // An ordinary run that sent a saved repair page goes on with its sync.
    return finishPage(
      { ...next, ...log },
      { ...page, done: repair === true },
      refusal,
    );
  }

  function preparePending(pending: Pending): void {
    checkRequest(pending.request);
    const incomplete = state.incomplete || pending.repairOf === undefined;
    save({ ...state, pending, incomplete });
  }

  // A batch the Hub refuses for good would be resent identically on every run,
  // so its page is dropped and recorded as a gap. A scan cannot skip a page, so
  // an inventory request abandons the scan and the next run starts a new one.
  // Keep the request pending on other refusals. Even a correlated
  // `invalid-request` can come from clock skew, version skew or a wrong route.
  function dropRefused(
    pending: Pending,
    error: unknown,
  ): PollResult | undefined {
    if (
      error instanceof PollStopped &&
      error.code === "invalid-request" &&
      error.operation === "hub-refusal"
    ) {
      const atMs = clock.wallMs();
      const { repairOf } = pending;
      // Let the next repair try other ranges before this refused one.
      const gaps =
        repairOf === undefined
          ? state.gaps
          : state.gaps.map((gap) =>
              gap.id === repairOf ? { ...gap, triedAtMs: atMs } : gap,
            );
      save({
        ...state,
        gaps,
        pending: { ...pending, invalidRequestAtMs: atMs },
      });
    }
    if (!(error instanceof BatchRefused)) throw error;
    const inventory = pending.request.kind.startsWith("intake.inventory.");
    const failure = reportFailure(error, onDiagnostic);
    const { cursor } = readFrom(state, pending) ?? state;
    const refusal: Refusal = {
      code: error.code,
      atMs: clock.wallMs(),
      cursor,
    };
    refusalFailure = failure;
    if (inventory) {
      save({
        ...abandonedScan(state, clock.wallMs()),
        lastRefusal: refusal,
      });
      refused += 1;
      return result(failure.code);
    }
    const next: Checkpoint = { ...state };
    delete next.pending;
    return settlePage(next, { ...pending, gap: true }, refusal);
  }

  async function acceptPending(
    pending: Pending,
  ): Promise<PollResult | undefined> {
    const { request } = pending;
    checkRequest(request);
    let response: Awaited<ReturnType<typeof sendRequest>>;
    try {
      response = await sendRequest(request, send, deadline, clock);
    } catch (error) {
      return dropRefused(pending, error);
    }
    if (request.kind === "intake.inventory.start") {
      if (
        response.kind !== "intake.inventory.boundary" ||
        !boundaryMatches(response.payload, target)
      )
        throw new PollStopped("invalid-reply", {
          operation: "reply-validation",
          cause:
            "The inventory boundary does not match the target or its time window",
        });
      if (response.payload.expiresAtMs <= clock.wallMs())
        throw new PollStopped("scan-boundary-expired");
      save({
        ...withoutScan(state),
        scan: { boundary: response.payload, pageSeq: 1 },
      });
      return undefined;
    }

    const next: Checkpoint = { ...state, lastAcknowledgedAtMs: clock.wallMs() };
    delete next.pending;
    delete next.unconfirmedDrop;
    if (request.kind === "intake.inventory.submit") {
      const { scan } = state;
      if (!scan) throw new PollStopped("invalid-checkpoint");
      if (pending.done) delete next.scan;
      else
        next.scan = {
          ...scan,
          pageSeq: scan.pageSeq + 1,
          snapshotToken: request.payload.snapshotToken,
          consistencyMode: request.payload.consistencyMode,
        };
    }
    return settlePage(next, pending);
  }

  function admitRead(incomplete: boolean): void {
    save({ ...state, lastReadAtMs: clock.wallMs(), incomplete });
    lastReadElapsedMs = clock.monotonicMs();
    reads += 1;
    spend += source.readCost;
  }

  async function readObservations(
    { readPage }: Extract<PollSource, { kind: "observations" }>,
    gap: Gap | undefined,
  ): Promise<PollResult | undefined> {
    const context: ReadContext = {
      ...readContext(
        target,
        gap ? gap.from : state.cursor,
        limits.pageItems,
        deadline,
        undefined,
      ),
      ...(gap ? { repair: { until: gap.to } } : {}),
    };
    admitRead(gap === undefined || state.incomplete);
    const observed = await bounded(deadline, "source-read", () =>
      readPage(context),
    );
    const page = observationPage(observed, context, target);
    const purpose = gap ? { repairOf: gap.id } : {};
    if (!page)
      return settlePage(
        { ...state },
        {
          nextCursor: context.cursor,
          done: true,
          gap: observed.gap ?? false,
          ...purpose,
        },
      );
    preparePending({ ...page, ...purpose });
    return undefined;
  }

  async function readNextPage(): Promise<PollResult | undefined> {
    if (source.kind === "observations")
      return readObservations(source, repair ? dueGap() : undefined);

    const { scan } = state;
    const context = readContext(
      target,
      state.cursor,
      limits.pageItems,
      deadline,
      scan,
    );
    admitRead(true);
    if (!scan) throw new PollStopped("invalid-checkpoint");
    const inventory = await bounded(deadline, "source-read", () =>
      source.readPage({
        ...context,
        pageSeq: scan.pageSeq,
        boundary: scan.boundary,
      }),
    );
    preparePending(inventoryPage(inventory, context, scan));
    return undefined;
  }

  async function waitForPace(pause: number): Promise<PollResult | undefined> {
    if (pause >= deadlineAt - clock.monotonicMs())
      return result("rate-limited");
    await bounded(deadline, "read-pace", () => clock.wait(pause, deadline));
    return undefined;
  }

  function rereadInvalidPage(pending: Pending): PollResult | undefined {
    const next = { ...state };
    delete next.pending;
    if (pending.repairOf === undefined)
      return settlePage(next, { ...pending, gap: true });
    save(next);
    return undefined;
  }

  function savedPace(at: number | undefined): number {
    const now = clock.wallMs();
    // A wall clock corrected after a refusal can precede the saved timestamp.
    return at === undefined || at > now
      ? 0
      : limits.minReadIntervalMs - (now - at);
  }

  async function prepareNextPage(): Promise<PollResult | undefined> {
    const savedPause = savedPace(state.lastReadAtMs);
    const elapsedPause =
      lastReadElapsedMs === undefined
        ? 0
        : lastReadElapsedMs + limits.minReadIntervalMs - clock.monotonicMs();
    const pause = Math.max(savedPause, elapsedPause);
    if (pause > 0) return waitForPace(pause);

    if (source.kind === "inventory" && !state.scan) {
      preparePending(startScan(target));
      return undefined;
    }
    return readNextPage();
  }

  async function resumePending(
    pending: Pending,
  ): Promise<PollResult | undefined> {
    if (pending.invalidRequestAtMs !== undefined) {
      const pause = savedPace(pending.invalidRequestAtMs);
      if (pause > 0) return waitForPace(pause);
      // An explicit repair can reread a refused range. A paused repair
      // already has a gap and does not have to hold up the ordinary sync.
      if (
        source.kind === "observations" &&
        (repair || pending.repairOf !== undefined)
      )
        return rereadInvalidPage(pending);
    }
    return acceptPending(pending);
  }

  async function pollPage(): Promise<PollResult | undefined> {
    if (deadline.aborted || clock.monotonicMs() >= deadlineAt)
      return result("deadline-passed");
    const { pending, scan } = state;
    if (scan && scan.boundary.expiresAtMs <= clock.wallMs())
      throw new PollStopped("scan-boundary-expired");
    if (pending) return resumePending(pending);
    if (repair && !dueGap())
      return result(whole(state) ? "complete" : "incomplete");
    if (source.readCost > limits.maxSpend - spend) return result("spend-limit");
    return prepareNextPage();
  }

  const finished = (outcome: PollResult): PollResult =>
    refusalFailure ? attachPollFailure(outcome, refusalFailure) : outcome;

  try {
    while (pages < limits.maxPages) {
      const completed = await pollPage();
      if (completed) return finished(completed);
    }
    return finished(result("page-limit"));
  } catch (error) {
    const failure = reportFailure(error, onDiagnostic);
    if (
      failure.code === "scan-boundary-expired" &&
      source.kind === "inventory"
    ) {
      try {
        save(abandonedScan(state, clock.wallMs()));
      } catch (clearError) {
        const cleared = reportFailure(clearError, onDiagnostic);
        return attachPollFailure(result(cleared.code), cleared);
      }
    }
    return attachPollFailure(result(failure.code), failure);
  }
}
