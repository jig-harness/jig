// Scope: bounded, restart-resumable repair of failed GitHub webhook deliveries
// from the GitHub App's delivery log. Scans newest-first back to the stored
// last good point, requests redelivery oldest-first for failed deliveries only,
// and advances the durable watermark through what succeeded or was redelivered.
import type {
  GithubDeliveryLog,
  GithubDeliveryLogEntry,
} from "../adapters/sources/delivery-log.ts";
import type {
  Decision,
  DeliveryRepairPosition,
  DeliveryRepairUpdate,
} from "../storage/index.ts";
import type { OnDefect } from "./defect.ts";

/** Maximum delivery-log list pages read in one repair pass (up to 2,000 items). */
export const MAX_REPAIR_LIST_PAGES = 20;
/** Maximum redelivery attempts requested in one repair pass. */
export const MAX_REPAIR_REDELIVERIES = 50;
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
  readonly onDefect?: OnDefect;
  readonly maxListPages?: number;
  readonly maxRedeliveries?: number;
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

function shouldRedeliver(
  entry: GithubDeliveryLogEntry,
  repositoryIds: ReadonlySet<string>,
  coveredGuids: ReadonlySet<string>,
): boolean {
  if (
    entry.repositoryId !== undefined &&
    repositoryIds.size > 0 &&
    !repositoryIds.has(entry.repositoryId)
  )
    return false;
  if (entry.guid !== "" && coveredGuids.has(entry.guid)) return false;
  return isRecoverableFailure(entry);
}

interface ScanOutcome {
  readonly scanned: GithubDeliveryLogEntry[];
  readonly succeededGuids: Set<string>;
  readonly reachedCutoff: boolean;
}

function collectPage(
  entries: readonly GithubDeliveryLogEntry[],
  bounds: {
    readonly position: DeliveryRepairPosition | undefined;
    readonly startedAtMs: number;
    readonly initialLookbackMs: number;
  },
  scanned: GithubDeliveryLogEntry[],
  succeededGuids: Set<string>,
): boolean {
  for (const entry of entries) {
    if (
      reachedStoredCutoff(
        entry,
        bounds.position,
        bounds.startedAtMs,
        bounds.initialLookbackMs,
      )
    )
      return true;
    if (entry.guid !== "" && isSuccess(entry)) succeededGuids.add(entry.guid);
    scanned.push(entry);
  }
  return false;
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

async function scanSinceCutoff(
  log: Pick<GithubDeliveryLog, "listPage">,
  bounds: {
    readonly position: DeliveryRepairPosition | undefined;
    readonly startedAtMs: number;
    readonly initialLookbackMs: number;
    readonly maxListPages: number;
    readonly signal?: AbortSignal;
  },
  report: (cause: string) => void,
): Promise<ScanOutcome | Extract<DeliveryRepairOutcome, { kind: "held" }>> {
  const scanned: GithubDeliveryLogEntry[] = [];
  const succeededGuids = new Set<string>();
  const seenUrls = new Set<string>();
  let nextUrl: string | undefined;

  for (let page = 0; page < bounds.maxListPages; page += 1) {
    if (bounds.signal?.aborted)
      return heldOutcome("cancelled", null, scanned.length);
    const pageResult = await log.listPage(nextUrl, bounds.signal);
    if (!pageResult.ok) {
      report(pageResult.failure.code);
      return heldOutcome(
        pageResult.failure.code,
        pageResult.failure.waitMs,
        scanned.length,
      );
    }
    const { entries, nextUrl: following } = pageResult.value;
    const hitCutoff = collectPage(entries, bounds, scanned, succeededGuids);
    if (hitCutoff || following === null) {
      return { scanned, succeededGuids, reachedCutoff: true };
    }
    if (seenUrls.has(following)) {
      report("invalid-reply");
      return heldOutcome("invalid-reply", null, scanned.length);
    }
    seenUrls.add(following);
    nextUrl = following;
  }

  return { scanned, succeededGuids, reachedCutoff: false };
}

async function replayEntries(
  log: Pick<GithubDeliveryLog, "redeliver">,
  scan: ScanOutcome,
  config: {
    readonly repositoryIds: ReadonlySet<string>;
    readonly maxRedeliveries: number;
    readonly signal?: AbortSignal;
    readonly save: (entry: GithubDeliveryLogEntry) => Promise<void>;
    readonly report: (cause: string) => void;
  },
): Promise<DeliveryRepairOutcome> {
  const ordered = [...scan.scanned].reverse();
  const coveredGuids = new Set(scan.succeededGuids);
  let redelivered = 0;
  let remaining = !scan.reachedCutoff;
  let advancedTo: GithubDeliveryLogEntry | undefined;

  const advance = (entry: GithubDeliveryLogEntry) => {
    if (scan.reachedCutoff) advancedTo = entry;
  };
  const commit = async () => {
    if (scan.reachedCutoff && advancedTo !== undefined) {
      await config.save(advancedTo);
    }
  };

  for (const entry of ordered) {
    if (!shouldRedeliver(entry, config.repositoryIds, coveredGuids)) {
      advance(entry);
      continue;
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
    if (entry.guid !== "") coveredGuids.add(entry.guid);
    advance(entry);
  }

  await commit();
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
    maxRedeliveries = MAX_REPAIR_REDELIVERIES,
    initialLookbackMs = INITIAL_REPAIR_LOOKBACK_MS,
  } = options;

  const report = (cause: string) =>
    onDefect?.({ stage: "repair", partition: "work", cause });

  async function savePosition(
    lastGoodId: number | null,
    lastGoodAtMs: number,
  ): Promise<void> {
    const decision = await storage.recordDeliveryRepairPosition({
      forgeId,
      lastGoodId,
      lastGoodAtMs,
      updatedAtMs: nowMs(),
    });
    if (!decision.ok) report(decision.code);
  }

  return {
    async repairOnce(signal): Promise<DeliveryRepairOutcome> {
      if (storage.serving && !storage.serving()) {
        return { kind: "skipped", reason: "not-serving" };
      }
      const startedAtMs = nowMs();
      const position = storage.deliveryRepairPosition(forgeId);
      const scan = await scanSinceCutoff(
        log,
        {
          position,
          startedAtMs,
          initialLookbackMs,
          maxListPages,
          ...(signal === undefined ? {} : { signal }),
        },
        report,
      );
      if ("kind" in scan) return scan;
      if (scan.scanned.length === 0) {
        if (position === undefined) await savePosition(null, startedAtMs);
        return {
          kind: "complete",
          scanned: 0,
          redelivered: 0,
          remaining: false,
        };
      }
      return await replayEntries(log, scan, {
        repositoryIds,
        maxRedeliveries,
        ...(signal === undefined ? {} : { signal }),
        save: (entry) => savePosition(entry.id, entry.deliveredAtMs),
        report,
      });
    },
  };
}
