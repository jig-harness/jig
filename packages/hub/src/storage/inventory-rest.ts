// Scope: a scan of the Hub's own that was interrupted, and how its next part
// goes on: where it stopped, and under which boundary.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  identifier,
  type Mutate,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  unchanged,
} from "./connection.ts";
import {
  appendPage,
  appendScan,
  BOUNDARY_LIFETIME_MS,
  checkScanStep,
  checkScope,
  inventoryTarget,
  keptCursor,
  readScan,
  receivedPages,
  storedPage,
} from "./inventory-records.ts";
import { canonicalJson } from "./records.ts";
import { latestEvent } from "./source-events.ts";
import type {
  InventoryRest,
  InventoryScan,
  InventoryScope,
  UnfinishedInventoryScan,
} from "./source-model.ts";
import { closeGap } from "./source-reads.ts";
import { checkSourcePartition } from "./source.ts";

/** An interrupted scan that got no further for this long is not gone on with. */
const RESUMABLE_MS = 24 * 3_600_000;

/** The scan of a scope that waits for its next part. There is one at most. */
function resumableScan(
  db: Queries,
  partition: string,
  scope: InventoryScope,
  sinceMs: number,
): InventoryScan | undefined {
  const row = first<{ entity: string }>(
    db,
    sql`SELECT entity FROM event_record AS scan WHERE p=${partition} AND family='inventory-scan'
      AND binding=${canonicalJson({ ...scope })} AND occurred_ms>${sinceMs}
      AND json_extract(body,'$.rest.step') IS NOT NULL
      AND revision=(SELECT MAX(revision) FROM event_record
        WHERE p=scan.p AND family=scan.family AND entity=scan.entity)
      ORDER BY occurred_ms DESC,entity LIMIT 1`,
  );
  return row && readScan(db, partition, row.entity);
}

/** A scan that starts over leaves no earlier one to go on with. */
export function dropUnfinished(
  tx: Queries,
  partition: string,
  scope: InventoryScope,
  nowMs: number,
) {
  const earlier = resumableScan(tx, partition, scope, nowMs - RESUMABLE_MS);
  if (earlier) appendScan(tx, { ...earlier, rest: null }, nowMs);
}

/** Give an interrupted scan a new boundary. It takes over the pages, so the
 * source is not asked for them again, and the baseline: no row that was decided
 * since the scan began is one that it missed. It also takes over their times:
 * a new boundary is no progress, so a scan that is stuck ends after a day. */
function renewScan(
  tx: Queries,
  scan: InventoryScan,
  scanBoundaryId: string,
  nowMs: number,
) {
  const renewed = {
    ...scan,
    scanBoundaryId,
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + BOUNDARY_LIFETIME_MS,
  };
  const { partition } = scan;
  const pages = receivedPages(tx, scan);
  const kept = latestEvent(
    tx,
    partition,
    "inventory-scan",
    scan.scanBoundaryId,
  );
  const progressAtMs = Math.max(
    kept?.occurredAtMs ?? 0,
    pages.at(-1)?.receivedAtMs ?? 0,
  );
  appendScan(tx, renewed, progressAtMs);
  for (const { receivedAtMs, ...page } of pages)
    appendPage(tx, renewed, page, receivedAtMs);
  appendScan(tx, { ...scan, settling: null, rest: null }, nowMs);
}

export function inventoryRestOperations<Result>(
  db: Queries,
  mutate: Mutate<Result>,
) {
  return {
    /** The interrupted scan of a scope that a later part may go on with. */
    unfinishedInventoryScan(
      partition: string,
      scope: InventoryScope,
      nowMs: number,
    ): UnfinishedInventoryScan | undefined {
      const p = checkSourcePartition(partition);
      const checked = checkScope(p, scope);
      const since = safeInteger(nowMs, "nowMs") - RESUMABLE_MS;
      return readQuery(() => {
        const scan = resumableScan(db, p, checked, since);
        if (!scan?.rest) return undefined;
        const last = latestEvent(db, p, "inventory-page", scan.scanBoundaryId);
        const next = last ? storedPage(last).next : null;
        // A page without a cursor does not say where the listing goes on.
        return last && !scan.complete && next === null
          ? undefined
          : { scan, rest: scan.rest, next };
      });
    },

    /** Go on with an interrupted scan under a new boundary. */
    renewInventoryScan(input: {
      readonly partition: string;
      readonly scanBoundaryId: string;
      readonly renewedBoundaryId: string;
      readonly nowMs: number;
    }): Result {
      const { partition, scanBoundaryId, nowMs } = checkScanStep(input);
      const renewedBoundaryId = identifier(input.renewedBoundaryId);
      return mutate(partition, [], (tx) => {
        const scan = readScan(tx, partition, scanBoundaryId);
        if (!scan) return refuse("not-found");
        if (!scan.rest || readScan(tx, partition, renewedBoundaryId))
          return refuse("revision-conflict");
        renewScan(tx, scan, renewedBoundaryId, nowMs);
        return changed;
      });
    },

    /** Keep where a resumable scan goes on, or null when no part follows. Once
     * all of it is `done`, the gap that an interruption left is closed. */
    recordInventoryRest(input: {
      readonly partition: string;
      readonly scanBoundaryId: string;
      readonly rest: InventoryRest | null;
      readonly done?: boolean;
      readonly nowMs: number;
    }): Result {
      const { partition, scanBoundaryId, nowMs } = checkScanStep(input);
      const rest = input.rest && {
        step: input.rest.step,
        cursor: keptCursor(input.rest.cursor),
        after: keptCursor(input.rest.after),
      };
      return mutate(partition, [], (tx) => {
        const scan = readScan(tx, partition, scanBoundaryId);
        if (!scan) return refuse("not-found");
        if (canonicalJson(scan.rest) === canonicalJson(rest)) return unchanged;
        if (!scan.rest) return refuse("revision-conflict");
        appendScan(tx, { ...scan, rest }, nowMs);
        if (input.done)
          closeGap(
            tx,
            { partition, target: inventoryTarget(scan.scope) },
            nowMs,
          );
        return changed;
      });
    },
  };
}
