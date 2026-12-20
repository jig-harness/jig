import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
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
  signal?: AbortSignal;
  /** Synchronous callback for private local diagnostics. */
  onDiagnostic?: PollDiagnosticHandler;
}

export interface PollResult {
  status: PollStatus;
  pages: number;
  reads: number;
  spend: number;
  incomplete: boolean;
  /** Batches the Hub refused for good and this run dropped. */
  refused: number;
  lastAcknowledgedAtMs?: number;
  lastCompletedAtMs?: number;
  lastGapAtMs?: number;
  /** The last dropped batch; its page position stays in the checkpoint. */
  lastRefusal?: { code: BatchRefusalCode; atMs: number };
}

const active = new Set<string>();
const wallMs = () => Temporal.Now.instant().epochMilliseconds;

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
  const next = { ...state, cursor: null, gapInProgress: false };
  delete next.scan;
  delete next.pending;
  return next;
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

function checkpointMatches(
  state: Checkpoint,
  target: PollTarget,
  source: PollSource,
): boolean {
  if (!scanMatches(state, target, source)) return false;
  const { pending, cursor } = state;
  if (!pending) return true;
  const { request, nextCursor } = pending;
  if (request.payload.idempotencyKey !== request.id) return false;
  if (source.kind === "inventory")
    return inventoryPendingMatches(pending, state, target);
  return (
    request.kind !== "intake.inventory.start" &&
    request.kind !== "intake.inventory.submit" &&
    nextCursor !== null &&
    nextCursor !== cursor &&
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limits.timeoutMs);
  const deadlineAt = performance.now() + limits.timeoutMs;
  const deadline = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  try {
    return await pollPages(options, path, deadline, deadlineAt);
  } catch (error) {
    const failure = reportFailure(error, options.onDiagnostic);
    return attachPollFailure({ ...initial, status: failure.code }, failure);
  } finally {
    clearTimeout(timer);
    active.delete(path);
  }
}

async function pollPages(
  { target, limits, source, send, onDiagnostic }: PollOptions,
  path: string,
  deadline: AbortSignal,
  deadlineAt: number,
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
      incomplete,
    } = state;
    return {
      status,
      pages,
      reads,
      spend,
      incomplete,
      refused,
      ...(lastRefusal !== undefined
        ? { lastRefusal: { code: lastRefusal.code, atMs: lastRefusal.atMs } }
        : {}),
      ...(lastAcknowledgedAtMs !== undefined ? { lastAcknowledgedAtMs } : {}),
      ...(lastCompletedAtMs !== undefined ? { lastCompletedAtMs } : {}),
      ...(lastGapAtMs !== undefined ? { lastGapAtMs } : {}),
    };
  }

  function progress(
    next: Checkpoint,
    done: boolean,
    gap: boolean,
    refusal?: Refusal,
  ): PollResult | undefined {
    const hasGap = state.gapInProgress || gap;
    next.incomplete = !done || hasGap;
    // Keep an unresolved gap across later polls until a repair or full rescan.
    next.gapInProgress = hasGap;
    if (gap) next.lastGapAtMs = wallMs();
    if (done && !hasGap) next.lastCompletedAtMs = wallMs();
    if (refusal) next.lastRefusal = refusal;
    save(next);
    pages += 1;
    if (refusal) refused += 1;
    return done ? result(hasGap ? "incomplete" : "complete") : undefined;
  }

  function preparePending(pending: Pending): void {
    checkRequest(pending.request);
    save({ ...state, pending, incomplete: true });
  }

  // A batch the Hub refuses for good would be resent identically on every run,
  // so its page is dropped and recorded as a gap. A scan cannot skip a page, so
  // an inventory request abandons the scan and the next run starts a new one.
  // Any other refusal concerns the transport, credential, grant or Hub and
  // keeps the request pending: dropping it would lose every page. The Hub also
  // answers `invalid-request` for a skewed clock, version skew or a wrong
  // route, so a second such page waits until the Hub has accepted a batch.
  function dropRefused(
    pending: Pending,
    error: unknown,
  ): PollResult | undefined {
    if (!(error instanceof BatchRefused)) throw error;
    const inventory = pending.request.kind.startsWith("intake.inventory.");
    const ambiguous = !inventory && error.code === "invalid-request";
    if (ambiguous && state.unconfirmedDrop) throw error;
    const failure = reportFailure(error, onDiagnostic);
    const refusal: Refusal = {
      code: error.code,
      atMs: wallMs(),
      cursor: state.cursor,
    };
    refusalFailure = failure;
    if (inventory) {
      save({
        ...withoutScan(state),
        incomplete: true,
        lastGapAtMs: wallMs(),
        lastRefusal: refusal,
      });
      refused += 1;
      return result(failure.code);
    }
    const next: Checkpoint = { ...state, cursor: pending.nextCursor };
    delete next.pending;
    if (ambiguous) next.unconfirmedDrop = true;
    return progress(next, pending.done, true, refusal);
  }

  async function acceptPending(
    pending: Pending,
  ): Promise<PollResult | undefined> {
    const { request } = pending;
    checkRequest(request);
    let response: Awaited<ReturnType<typeof sendRequest>>;
    try {
      response = await sendRequest(request, send, deadline);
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
      if (response.payload.expiresAtMs <= wallMs())
        throw new PollStopped("scan-boundary-expired");
      save({
        ...withoutScan(state),
        scan: { boundary: response.payload, pageSeq: 1 },
      });
      return undefined;
    }

    const next: Checkpoint = {
      ...state,
      cursor: pending.nextCursor,
      lastAcknowledgedAtMs: wallMs(),
    };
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
    return progress(next, pending.done, pending.gap);
  }

  async function readNextPage(): Promise<PollResult | undefined> {
    const { scan } = state;
    const context = readContext(
      target,
      state.cursor,
      limits.pageItems,
      deadline,
      scan,
    );
    save({ ...state, lastReadAtMs: wallMs(), incomplete: true });
    lastReadElapsedMs = performance.now();
    reads += 1;
    spend += source.readCost;
    if (source.kind === "observations") {
      const observed = await bounded(deadline, "source-read", () =>
        source.readPage(context),
      );
      const page = observationPage(observed, context, target);
      if (!page) return progress({ ...state }, true, observed.gap ?? false);
      preparePending(page);
      return undefined;
    }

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

  async function prepareNextPage(): Promise<PollResult | undefined> {
    const savedPause =
      state.lastReadAtMs === undefined
        ? 0
        : state.lastReadAtMs + limits.minReadIntervalMs - wallMs();
    const elapsedPause =
      lastReadElapsedMs === undefined
        ? 0
        : lastReadElapsedMs + limits.minReadIntervalMs - performance.now();
    const pause = Math.max(savedPause, elapsedPause);
    if (pause >= deadlineAt - performance.now()) return result("rate-limited");
    if (pause > 0) {
      await bounded(deadline, "read-pace", () =>
        wait(pause, undefined, { signal: deadline }),
      );
      return undefined;
    }

    if (source.kind === "inventory" && !state.scan) {
      preparePending(startScan(target));
      return undefined;
    }
    return readNextPage();
  }

  async function pollPage(): Promise<PollResult | undefined> {
    if (deadline.aborted || performance.now() >= deadlineAt)
      return result("deadline-passed");
    const { pending, scan } = state;
    if (scan && scan.boundary.expiresAtMs <= wallMs())
      throw new PollStopped("scan-boundary-expired");
    if (pending) return acceptPending(pending);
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
        save({
          ...withoutScan(state),
          incomplete: true,
          lastGapAtMs: wallMs(),
        });
      } catch (clearError) {
        const cleared = reportFailure(clearError, onDiagnostic);
        return attachPollFailure(result(cleared.code), cleared);
      }
    }
    return attachPollFailure(result(failure.code), failure);
  }
}
