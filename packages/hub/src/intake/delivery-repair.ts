// Scope: bounded, restart-resumable repair of failed GitHub webhook deliveries
// from the GitHub App's delivery log. Scans newest-first back to the stored
// last good point (carrying a bounded backfill cursor across passes when more
// than one pass of pages lies in the gap), requests redelivery oldest-first
// for failed deliveries only (capped per GUID), and advances the durable
// watermark through what succeeded or was redelivered.
import {
  type GithubDeliveryLog,
  type GithubDeliveryLogEntry,
  INITIAL_DELIVERIES_URL,
} from "../adapters/sources/delivery-log.ts";
import type {
  Decision,
  DeliveryRepairPosition,
  DeliveryRepairUpdate,
} from "../storage/index.ts";
import type { OnDefect } from "./defect.ts";

/** Maximum delivery-log list pages read in one repair pass (up to 2,000 items). */
export const MAX_REPAIR_LIST_PAGES = 20;
/** Maximum total backfill pages scanned across multi-pass catch-up (10,000 items). */
const MAX_REPAIR_BACKFILL_PAGES = 100;
/** Maximum redelivery attempts requested in one repair pass. */
export const MAX_REPAIR_REDELIVERIES = 50;
/** Maximum redelivery requests per delivery GUID to prevent amplification loops. */
const MAX_REPAIR_ATTEMPTS_PER_GUID = 3;
/** Maximum tracked GUID entries in memory for attempt capping. */
const MAX_TRACKED_GUIDS = 2_000;
/** How far back a brand-new Hub without a stored position scans on first start. */
export const INITIAL_REPAIR_LOOKBACK_MS = 3_600_000;
/** Safety overlap when matching the cutoff by timestamp. */
const CLOCK_SKEW_MS = 60_000;

export interface DeliveryRepairStorage {
  deliveryRepairPosition(forgeId: string): DeliveryRepairPosition | undefined;
  recordDeliveryRepairPosition(
    input: DeliveryRepairUpdate,
  ): Decision | Promise<Decision>;
  serving?(): boolean;
}

export interface DeliveryRepairOptions {
  readonly forgeId: string;
  readonly log: Pick<GithubDeliveryLog, "listPage" | "redeliver">;
  readonly storage: DeliveryRepairStorage;
  /** Configured repository IDs. Deliveries carrying a repository ID outside
   * this set are skipped without asking GitHub to redeliver them. */
  readonly repositoryIds: ReadonlySet<string>;
  readonly nowMs: () => number;
  /** Optional readiness guard (e.g. serving and not in recovery quarantine). */
  readonly canAccept?: () => boolean;
  readonly onDefect?: OnDefect;
  readonly maxListPages?: number;
  readonly maxBackfillPages?: number;
  readonly maxRedeliveries?: number;
  readonly maxAttemptsPerGuid?: number;
  readonly initialLookbackMs?: number;
}

export type DeliveryRepairOutcome =
  | {
      readonly kind: "complete" | "partial";
      readonly scanned: number;
      readonly redelivered: number;
      readonly remaining: boolean;
    }
  | {
      readonly kind: "held";
      readonly code: string;
      readonly waitMs: number | null;
      readonly scanned: number;
      readonly redelivered: number;
    }
  | { readonly kind: "skipped"; readonly reason: "not-serving" };

export interface DeliveryRepair {
  repairOnce(signal?: AbortSignal): Promise<DeliveryRepairOutcome>;
}

/** Whether a delivery's outcome represents a transient failure that GitHub
 * should send again (5xx, 408/429, or 0/null when the Hub was unreachable). */
function isRecoverableFailure(entry: GithubDeliveryLogEntry): boolean {
  const { statusCode } = entry;
  if (statusCode === null || statusCode === 0) return true;
  if (statusCode >= 200 && statusCode < 300) return false;
  return statusCode === 408 || statusCode === 429 || statusCode >= 500;
}

function isSuccess(entry: GithubDeliveryLogEntry): boolean {
  return (
    entry.statusCode !== null &&
    entry.statusCode >= 200 &&
    entry.statusCode < 300
  );
}

function reachedStoredCutoff(
  entry: GithubDeliveryLogEntry,
  position: DeliveryRepairPosition | undefined,
  startedAtMs: number,
  initialLookbackMs: number,
): boolean {
  if (position === undefined) {
    return entry.deliveredAtMs < startedAtMs - initialLookbackMs;
  }
  if (position.lastGoodId !== null) {
    return entry.id <= position.lastGoodId;
  }
  return entry.deliveredAtMs < position.lastGoodAtMs - CLOCK_SKEW_MS;
}

function recordGuidAttempt(attempts: Map<string, number>, guid: string): void {
  if (guid === "") return;
  const next = (attempts.get(guid) ?? 0) + 1;
  attempts.delete(guid);
  attempts.set(guid, next);
  if (attempts.size > MAX_TRACKED_GUIDS) {
    const oldest = attempts.keys().next().value;
    if (oldest !== undefined) attempts.delete(oldest);
  }
}

function shouldRedeliver(
  entry: GithubDeliveryLogEntry,
  repositoryIds: ReadonlySet<string>,
  coveredGuids: ReadonlySet<string>,
  attempts: ReadonlyMap<string, number>,
  maxAttemptsPerGuid: number,
): boolean {
  if (
    entry.repositoryId !== undefined &&
    repositoryIds.size > 0 &&
    !repositoryIds.has(entry.repositoryId)
  )
    return false;
  if (entry.guid !== "") {
    if (coveredGuids.has(entry.guid)) return false;
    if ((attempts.get(entry.guid) ?? 0) >= maxAttemptsPerGuid) return false;
  }
  return isRecoverableFailure(entry);
}

interface BackfillScan {
  readonly position: DeliveryRepairPosition | undefined;
  readonly startedAtMs: number;
  readonly scanned: GithubDeliveryLogEntry[];
  readonly succeededGuids: Set<string>;
  readonly seenUrls: Set<string>;
  nextUrl: string | undefined;
  pagesRead: number;
  done: boolean;
}

const heldOutcome = (
  code: string,
  waitMs: number | null,
  scanned: number,
  redelivered = 0,
): Extract<DeliveryRepairOutcome, { kind: "held" }> => ({
  kind: "held",
  code,
  waitMs,
  scanned,
  redelivered,
});

function collectPage(
  entries: readonly GithubDeliveryLogEntry[],
  scan: BackfillScan,
  initialLookbackMs: number,
): boolean {
  for (const entry of entries) {
    if (
      reachedStoredCutoff(
        entry,
        scan.position,
        scan.startedAtMs,
        initialLookbackMs,
      )
    )
      return true;
    if (entry.guid !== "" && isSuccess(entry))
      scan.succeededGuids.add(entry.guid);
    scan.scanned.push(entry);
  }
  return false;
}

async function advanceScan(
  log: Pick<GithubDeliveryLog, "listPage">,
  scan: BackfillScan,
  bounds: {
    readonly maxListPages: number;
    readonly maxBackfillPages: number;
    readonly initialLookbackMs: number;
    readonly canAccept: () => boolean;
    readonly signal?: AbortSignal;
    readonly report: (cause: string) => void;
  },
): Promise<DeliveryRepairOutcome | undefined> {
  for (let page = 0; page < bounds.maxListPages; page += 1) {
    if (!bounds.canAccept()) return { kind: "skipped", reason: "not-serving" };
    if (bounds.signal?.aborted)
      return heldOutcome("cancelled", null, scan.scanned.length);
    const pageResult = await log.listPage(scan.nextUrl, bounds.signal);
    if (!pageResult.ok) {
      bounds.report(pageResult.failure.code);
      return heldOutcome(
        pageResult.failure.code,
        pageResult.failure.waitMs,
        scan.scanned.length,
      );
    }
    scan.pagesRead += 1;
    const { entries, nextUrl: following } = pageResult.value;
    const hitCutoff = collectPage(entries, scan, bounds.initialLookbackMs);
    if (
      hitCutoff ||
      following === null ||
      scan.pagesRead >= bounds.maxBackfillPages
    ) {
      scan.nextUrl = undefined;
      scan.done = true;
      return undefined;
    }
    if (scan.seenUrls.has(following)) {
      bounds.report("invalid-reply");
      return heldOutcome("invalid-reply", null, scan.scanned.length);
    }
    scan.seenUrls.add(following);
    scan.nextUrl = following;
  }
  return undefined;
}

async function replayEntries(
  log: Pick<GithubDeliveryLog, "redeliver">,
  scan: BackfillScan,
  config: {
    readonly repositoryIds: ReadonlySet<string>;
    readonly maxRedeliveries: number;
    readonly maxAttemptsPerGuid: number;
    readonly attempts: Map<string, number>;
    readonly canAccept: () => boolean;
    readonly signal?: AbortSignal;
    readonly save: (
      entry: GithubDeliveryLogEntry,
    ) => Promise<string | undefined>;
    readonly report: (cause: string) => void;
  },
): Promise<DeliveryRepairOutcome> {
  const ordered = [...scan.scanned].reverse();
  const coveredGuids = new Set(scan.succeededGuids);
  let redelivered = 0;
  let remaining = false;
  let advancedTo: GithubDeliveryLogEntry | undefined;

  const commit = async () =>
    advancedTo === undefined ? undefined : await config.save(advancedTo);

  for (const entry of ordered) {
    if (
      !shouldRedeliver(
        entry,
        config.repositoryIds,
        coveredGuids,
        config.attempts,
        config.maxAttemptsPerGuid,
      )
    ) {
      advancedTo = entry;
      continue;
    }
    if (!config.canAccept()) {
      await commit();
      return { kind: "skipped", reason: "not-serving" };
    }
    if (redelivered >= config.maxRedeliveries) {
      remaining = true;
      break;
    }
    const asked = await log.redeliver(entry.id, config.signal);
    if (!asked.ok) {
      config.report(asked.failure.code);
      await commit();
      return heldOutcome(
        asked.failure.code,
        asked.failure.waitMs,
        scan.scanned.length,
        redelivered,
      );
    }
    redelivered += 1;
    recordGuidAttempt(config.attempts, entry.guid);
    if (entry.guid !== "") coveredGuids.add(entry.guid);
    advancedTo = entry;
  }

  const saveError = await commit();
  if (saveError !== undefined) {
    return heldOutcome(saveError, null, scan.scanned.length, redelivered);
  }
  return {
    kind: remaining ? "partial" : "complete",
    scanned: scan.scanned.length,
    redelivered,
    remaining,
  };
}

export function createDeliveryRepair(
  options: DeliveryRepairOptions,
): DeliveryRepair {
  const {
    forgeId,
    log,
    storage,
    repositoryIds,
    nowMs,
    onDefect,
    maxListPages = MAX_REPAIR_LIST_PAGES,
    maxBackfillPages = MAX_REPAIR_BACKFILL_PAGES,
    maxRedeliveries = MAX_REPAIR_REDELIVERIES,
    maxAttemptsPerGuid = MAX_REPAIR_ATTEMPTS_PER_GUID,
    initialLookbackMs = INITIAL_REPAIR_LOOKBACK_MS,
  } = options;

  const canAccept = () =>
    (storage.serving?.() ?? true) && (options.canAccept?.() ?? true);
  const report = (cause: string) =>
    onDefect?.({ stage: "repair", partition: "work", cause });
  const attempts = new Map<string, number>();
  let backfill: BackfillScan | undefined;

  async function savePosition(
    lastGoodId: number | null,
    lastGoodAtMs: number,
  ): Promise<string | undefined> {
    const decision = await storage.recordDeliveryRepairPosition({
      forgeId,
      lastGoodId,
      lastGoodAtMs,
      updatedAtMs: nowMs(),
    });
    if (!decision.ok) {
      report(decision.code);
      return decision.code;
    }
    return undefined;
  }

  function startBackfill(
    position: DeliveryRepairPosition | undefined,
    startedAtMs: number,
  ): BackfillScan {
    return {
      position,
      startedAtMs,
      scanned: [],
      succeededGuids: new Set<string>(),
      seenUrls: new Set<string>([INITIAL_DELIVERIES_URL]),
      nextUrl: undefined,
      pagesRead: 0,
      done: false,
    };
  }

  function shouldResetBackfill(outcome: DeliveryRepairOutcome): boolean {
    return (
      outcome.kind === "skipped" ||
      (outcome.kind === "held" && outcome.code === "invalid-reply")
    );
  }

  return {
    async repairOnce(signal): Promise<DeliveryRepairOutcome> {
      if (!canAccept()) {
        backfill = undefined;
        return { kind: "skipped", reason: "not-serving" };
      }
      const scan =
        backfill ??
        startBackfill(storage.deliveryRepairPosition(forgeId), nowMs());
      const signalOpt = signal === undefined ? {} : { signal };
      const stopped = await advanceScan(log, scan, {
        maxListPages,
        maxBackfillPages,
        initialLookbackMs,
        canAccept,
        ...signalOpt,
        report,
      });
      if (stopped !== undefined) {
        if (shouldResetBackfill(stopped)) backfill = undefined;
        return stopped;
      }
      if (!scan.done) {
        backfill = scan;
        return {
          kind: "partial",
          scanned: scan.scanned.length,
          redelivered: 0,
          remaining: true,
        };
      }
      backfill = undefined;
      if (scan.scanned.length === 0) {
        const saveError =
          scan.position === undefined
            ? await savePosition(null, scan.startedAtMs)
            : undefined;
        return saveError === undefined
          ? { kind: "complete", scanned: 0, redelivered: 0, remaining: false }
          : heldOutcome(saveError, null, 0);
      }
      return await replayEntries(log, scan, {
        repositoryIds,
        maxRedeliveries,
        maxAttemptsPerGuid,
        attempts,
        canAccept,
        ...signalOpt,
        save: (entry) => savePosition(entry.id, entry.deliveredAtMs),
        report,
      });
    },
  };
}
