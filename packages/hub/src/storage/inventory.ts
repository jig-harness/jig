// Scope: Hub-run inventory scans. A scan only nominates rows it did not see:
// each deletion also needs the whole contiguous enumeration, a live boundary,
// a row no newer than the baseline and a direct read that found it absent.
import { sql } from "drizzle-orm/sql";
import { digestBytes } from "../recovery-log/integrity.ts";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  type Mutate,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  storedIdentifier,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import {
  appendEvent,
  decidingRevision,
  decodeEvent,
  latestEvent,
  type SourceEvent,
  type StoredEvent,
} from "./source-events.ts";
import { pageLimit } from "./source-items.ts";
import { retractItemLinks } from "./source-links.ts";
import type {
  InventoryCandidate,
  InventoryDeletion,
  InventoryPage,
  InventoryScan,
  InventoryScanStart,
  InventoryScope,
} from "./source-model.ts";
import { checkedCapture, closeGap, latestWatermark } from "./source-reads.ts";
import {
  decodeRow,
  type ItemRow,
  readRow,
  type StoredRow,
  UNVERIFIED_KEY,
  writeRow,
} from "./source-row.ts";
import { addInvalidation, checkSourcePartition } from "./source.ts";

/** A boundary lives 15 minutes from its issue. Nothing extends it. */
const BOUNDARY_LIFETIME_MS = 15 * 60_000;
const MAX_PAGE_IDS = 500;

function invalid(reason: string): never {
  throw new HubStorageError("invalid-input", reason);
}

/** A tracker partition holds issues and a repository partition holds pulls. */
function checkScope(partition: string, scope: InventoryScope): InventoryScope {
  if (scope.kind === "pulls") {
    if (!partition.startsWith("repo:")) invalid("pulls belong to a repository");
    return { kind: "pulls" };
  }
  if (!partition.startsWith("tracker:")) invalid("issues belong to a tracker");
  return {
    kind: "issues",
    namespace: scope.namespace === null ? null : identifier(scope.namespace),
  };
}

/** The target that stands for a whole scope: where the gap of a scan that
 * failed is kept until a scan of the scope completes. */
export function inventoryTarget(scope: InventoryScope): string {
  return canonicalJson([
    "inventory",
    ...(scope.kind === "pulls" ? ["pulls"] : ["issues", scope.namespace]),
  ]);
}

function storedScope(value: unknown): InventoryScope {
  if (typeof value === "object" && value !== null && "kind" in value) {
    if (value.kind === "pulls") return { kind: "pulls" };
    if (
      value.kind === "issues" &&
      "namespace" in value &&
      (value.namespace === null || typeof value.namespace === "string")
    )
      return { kind: "issues", namespace: value.namespace };
  }
  throw new HubStorageError("invalid-database", "invalid stored scan scope");
}

interface StoredPage {
  readonly pageSeq: number;
  readonly totalPages: number | null;
  readonly complete: boolean;
  readonly presentIds: readonly string[];
}

function storedPage({ revision, body }: SourceEvent): StoredPage {
  const { totalPages, complete, presentIds } = body;
  if (
    typeof complete !== "boolean" ||
    !Array.isArray(presentIds) ||
    !presentIds.every((id): id is string => typeof id === "string")
  )
    throw new HubStorageError("invalid-database", "invalid stored scan page");
  return {
    pageSeq: revision,
    totalPages:
      totalPages === null ? null : storedInteger(totalPages, "scan pages", 1),
    complete,
    presentIds,
  };
}

/** How far the pages received take the enumeration. */
function scanProgress(last: SourceEvent | undefined, completedAtMs: unknown) {
  if (!last)
    return {
      pagesReceived: 0,
      totalPages: null,
      complete: false,
      completedAtMs: null,
    };
  const { pageSeq, totalPages, complete } = storedPage(last);
  return {
    pagesReceived: pageSeq,
    totalPages,
    complete,
    completedAtMs: complete
      ? storedInteger(completedAtMs, "scan completion time")
      : null,
  };
}

function readScan(
  db: Queries,
  partition: string,
  scanBoundaryId: string,
): InventoryScan | undefined {
  const event = latestEvent(db, partition, "inventory-scan", scanBoundaryId);
  if (!event) return undefined;
  const { body } = event;
  return {
    partition,
    scope: storedScope(body.scope),
    scanBoundaryId,
    grantRevision: storedInteger(body.grantRevision, "scan grant", 1),
    baselineEvidenceRevision: storedInteger(
      body.baselineEvidenceRevision,
      "scan baseline",
      1,
    ),
    issuedAtMs: storedInteger(body.issuedAtMs, "scan issue time"),
    expiresAtMs: storedInteger(body.expiresAtMs, "scan expiry"),
    ...scanProgress(
      latestEvent(db, partition, "inventory-page", scanBoundaryId),
      body.completedAtMs,
    ),
  };
}

/** A scan acts only for the grant it was issued under, until it expires. */
function liveScan(
  db: Queries,
  input: {
    readonly partition: string;
    readonly scanBoundaryId: string;
    readonly grantRevision: number;
    readonly nowMs: number;
  },
) {
  const scan = readScan(db, input.partition, input.scanBoundaryId);
  if (!scan) return refuse("not-found");
  if (scan.grantRevision !== input.grantRevision) return refuse("grant-stale");
  if (input.nowMs >= scan.expiresAtMs) return refuse("scan-boundary-expired");
  return { ok: true, scan } as const;
}

function scopeSql(scope: InventoryScope) {
  return scope.kind === "pulls"
    ? {
        rows: sql`i.source_kind='pull'`,
        sourceId: sql`CAST(i.pr_number AS TEXT)`,
      }
    : {
        rows: sql`i.source_kind='issue' AND json_extract(i.item,'$[0]') IS ${scope.namespace}`,
        sourceId: sql`json_extract(i.item,'$[1]')`,
      };
}

/** Rows of the scan's scope that are as old as its baseline and that no page
 * named. Meaningful only once the enumeration is complete. */
function unseen(scan: InventoryScan) {
  const { rows, sourceId } = scopeSql(scan.scope);
  return sql`i.p=${scan.partition} AND ${rows}
    AND i.evidence_rev<=${scan.baselineEvidenceRevision}
    AND ${sourceId} NOT IN (${presentIds(scan)})`;
}

function presentIds({ partition, scanBoundaryId }: InventoryScan) {
  return sql`SELECT seen.value FROM event_record AS page,json_each(page.body,'$.presentIds') AS seen
    WHERE page.p=${partition} AND page.family='inventory-page' AND page.entity=${scanBoundaryId}`;
}

/** Mark what a complete scan missed, and unmark what it saw. The mark is not a
 * fact, so the evidence revision stays. */
function markUnseen(tx: Queries, scan: InventoryScan) {
  const { rows, sourceId } = scopeSql(scan.scope);
  const mark = sql`json_extract(i.presence,${`$.${UNVERIFIED_KEY}`})`;
  const missed = tx.all<StoredRow>(
    sql`SELECT i.* FROM source_item AS i WHERE ${unseen(scan)} AND ${mark} IS NULL`,
  );
  const seen = tx.all<StoredRow>(
    sql`SELECT i.* FROM source_item AS i WHERE i.p=${scan.partition} AND ${rows}
      AND ${mark} IS NOT NULL AND ${sourceId} IN (${presentIds(scan)})`,
  );
  const write = (stored: StoredRow, unverified: boolean) => {
    const row = decodeRow(stored);
    writeRow(tx, { ...row, unverified }, row.evidenceRevision);
  };
  for (const row of missed) write(row, true);
  for (const row of seen) write(row, false);
}

function checkPage(input: InventoryPage): StoredPage {
  const pageSeq = safeInteger(input.pageSeq, "page sequence", 1);
  if (input.presentIds.length > MAX_PAGE_IDS)
    invalid("a scan page names at most 500 items");
  const ids = input.presentIds.map(identifier);
  if (new Set(ids).size !== ids.length) invalid("a scan page repeats an item");
  return {
    pageSeq,
    totalPages:
      input.totalPages === undefined
        ? null
        : safeInteger(input.totalPages, "total pages", 1),
    complete: input.complete === true,
    presentIds: ids,
  };
}

/** The next page must follow the last one, and the last page must be the one
 * its total names: anything else is a gap or a moved enumeration. No page can
 * follow the last one, whose total already equals the pages received. */
function followsScan(scan: InventoryScan, page: StoredPage): boolean {
  const total = page.totalPages ?? scan.totalPages;
  return (
    page.pageSeq === scan.pagesReceived + 1 &&
    (scan.totalPages === null || total === scan.totalPages) &&
    (total === null || page.pageSeq <= total) &&
    (!page.complete || page.totalPages === page.pageSeq)
  );
}

function receivedPage(
  tx: Queries,
  { partition, scanBoundaryId }: InventoryScan,
  pageSeq: number,
): StoredPage | undefined {
  const row = first<StoredEvent>(
    tx,
    sql`SELECT revision,occurred_ms,body FROM event_record WHERE p=${partition}
      AND family='inventory-page' AND entity=${scanBoundaryId} AND revision=${pageSeq}`,
  );
  return row && storedPage(decodeEvent(row));
}

function appendScan(
  tx: Queries,
  scan: Pick<
    InventoryScan,
    | "partition"
    | "scope"
    | "scanBoundaryId"
    | "grantRevision"
    | "baselineEvidenceRevision"
    | "issuedAtMs"
    | "expiresAtMs"
    | "completedAtMs"
  >,
  occurredAtMs: number,
) {
  const { partition, scanBoundaryId, ...boundary } = scan;
  appendEvent(tx, {
    partition,
    family: "inventory-scan",
    entity: scanBoundaryId,
    binding: canonicalJson({ ...scan.scope }),
    occurredAtMs,
    body: {
      scope: { ...boundary.scope },
      grantRevision: boundary.grantRevision,
      baselineEvidenceRevision: boundary.baselineEvidenceRevision,
      issuedAtMs: boundary.issuedAtMs,
      expiresAtMs: boundary.expiresAtMs,
      completedAtMs: boundary.completedAtMs,
    },
  });
}

/** Whether this direct read settles that the item is gone. */
function provesAbsence(
  tx: Queries,
  scan: InventoryScan,
  input: InventoryDeletion,
): boolean {
  return (
    latestWatermark(tx, input.captured) === input.captured.watermark &&
    scan.completedAtMs !== null &&
    input.verifiedAtMs >= scan.completedAtMs &&
    input.verifiedAtMs <= input.nowMs &&
    !!first(
      tx,
      sql`SELECT 1 FROM source_item AS i WHERE ${unseen(scan)} AND i.item=${input.item}`,
    )
  );
}

function sourceIdOf(row: ItemRow): string {
  if (row.prNumber !== null) return String(row.prNumber);
  const key = parseStoredJson(row.item);
  const id = Array.isArray(key) ? (key as unknown[])[1] : undefined;
  if (typeof id !== "string")
    throw new HubStorageError("invalid-database", "invalid stored item key");
  return id;
}

/** Remove the row with its own facets and links, keep a deletion marker and
 * tell the work partition. Nobody else's link to the item is touched. */
function removeItem(tx: Queries, row: ItemRow, input: InventoryDeletion) {
  const { partition, item, scanBoundaryId, grantRevision, verifiedAtMs } =
    input;
  const sourceRevision = Math.max(
    1,
    ...Object.values(row.families).map(({ revision }) => revision),
  );
  const verification = canonicalJson({
    scanBoundaryId,
    subjectId: sourceIdOf(row),
    sourceStatus: "absent",
    verifiedSourceRevision: sourceRevision,
    grantRevision,
    verifiedAtMs,
  });
  retractItemLinks(tx, {
    partition,
    item,
    sourceRevision,
    observedAtMs: verifiedAtMs,
  });
  tx.run(sql`DELETE FROM item_facet WHERE p=${partition} AND item=${item}`);
  tx.run(sql`DELETE FROM source_item WHERE p=${partition} AND item=${item}`);
  appendEvent(tx, {
    partition,
    family: "inventory-deletion",
    entity: item,
    binding: scanBoundaryId,
    occurredAtMs: verifiedAtMs,
    body: {
      scanBoundaryId,
      grantRevision,
      sourceRevision,
      evidenceRevision: row.evidenceRevision,
      verifiedAtMs,
      hubVerificationDigest: digestBytes(
        new TextEncoder().encode(verification),
      ),
    },
  });
  closeGap(tx, input.captured, verifiedAtMs);
  addInvalidation(
    tx,
    partition,
    item,
    canonicalJson({
      version: 1,
      kind: "deletion",
      entity: item,
      trust: "trusted",
    }),
  );
}

function checkedDeletion(input: InventoryDeletion): InventoryDeletion {
  const captured = checkedCapture(input.captured);
  if (captured.partition !== input.partition || captured.target !== input.item)
    invalid("the confirming read is about another target");
  safeInteger(input.verifiedAtMs, "verification time");
  safeInteger(input.nowMs, "nowMs");
  return { ...input, captured };
}

export function inventoryOperations<Result>(
  db: Queries,
  mutate: Mutate<Result>,
) {
  return {
    /** Issue a boundary. Repeating it returns the same one, never a later
     * expiry. Every row decided earlier is at or below its baseline. */
    startInventoryScan(input: InventoryScanStart): Result {
      const partition = checkSourcePartition(input.partition);
      const scope = checkScope(partition, input.scope);
      const scanBoundaryId = identifier(input.scanBoundaryId);
      const grantRevision = safeInteger(
        input.grantRevision,
        "grant revision",
        1,
      );
      const issuedAtMs = safeInteger(input.nowMs, "nowMs");
      return mutate(partition, [], (tx) => {
        const prior = readScan(tx, partition, scanBoundaryId);
        if (prior)
          return prior.grantRevision === grantRevision &&
            canonicalJson(prior.scope) === canonicalJson(scope)
            ? unchanged
            : refuse("revision-conflict");
        appendScan(
          tx,
          {
            partition,
            scope,
            scanBoundaryId,
            grantRevision,
            baselineEvidenceRevision: decidingRevision(tx, partition),
            issuedAtMs,
            expiresAtMs: issuedAtMs + BOUNDARY_LIFETIME_MS,
            completedAtMs: null,
          },
          issuedAtMs,
        );
        return changed;
      });
    },

    inventoryScan(
      partition: string,
      scanBoundaryId: string,
    ): InventoryScan | undefined {
      const p = checkSourcePartition(partition);
      const id = identifier(scanBoundaryId);
      return readQuery(() => readScan(db, p, id));
    },

    /** Keep one page. Only the page that completes the enumeration changes any
     * row, and it only marks the ones the whole scan missed. */
    recordInventoryPage(input: InventoryPage): Result {
      const partition = checkSourcePartition(input.partition);
      identifier(input.scanBoundaryId);
      const nowMs = safeInteger(input.nowMs, "nowMs");
      const page = checkPage(input);
      return mutate(partition, [], (tx) => {
        const live = liveScan(tx, input);
        if (!live.ok) return live;
        const { scan } = live;
        const received = receivedPage(tx, scan, page.pageSeq);
        if (received)
          return canonicalJson({ ...received }) === canonicalJson({ ...page })
            ? unchanged
            : refuse("revision-conflict");
        if (!followsScan(scan, page)) return refuse("stale-revision");
        appendEvent(tx, {
          partition,
          family: "inventory-page",
          entity: scan.scanBoundaryId,
          binding: canonicalJson({ ...scan.scope }),
          occurredAtMs: nowMs,
          body: {
            totalPages: page.totalPages ?? scan.totalPages,
            complete: page.complete,
            presentIds: page.presentIds,
          },
        });
        if (page.complete) {
          appendScan(tx, { ...scan, completedAtMs: nowMs }, nowMs);
          markUnseen(tx, scan);
          closeGap(
            tx,
            { partition, target: inventoryTarget(scan.scope) },
            nowMs,
          );
        }
        return changed;
      });
    },

    /** Rows a complete scan missed, in item order. Pass the last item as
     * `after` to go past the ones a read could not settle. */
    inventoryDeletionCandidates(
      partition: string,
      scanBoundaryId: string,
      limit: number,
      after?: string,
    ): readonly InventoryCandidate[] {
      const p = checkSourcePartition(partition);
      const id = identifier(scanBoundaryId);
      const size = pageLimit(limit);
      const from = after === undefined ? "" : identifier(after);
      return readQuery(() => {
        const scan = readScan(db, p, id);
        if (!scan?.complete) return [];
        const { sourceId } = scopeSql(scan.scope);
        return db
          .all<{ item: string; source_id: string; evidence_rev: bigint }>(
            sql`SELECT i.item,${sourceId} AS source_id,i.evidence_rev FROM source_item AS i
              WHERE ${unseen(scan)} AND i.item>${from} ORDER BY i.item LIMIT ${size}`,
          )
          .map((row) => ({
            partition: p,
            item: storedIdentifier(row.item),
            target: storedIdentifier(row.item),
            sourceId: storedIdentifier(row.source_id),
            evidenceRevision: storedInteger(
              row.evidence_rev,
              "source_item.evidence_rev",
              1,
            ),
          }));
      });
    },

    /** Delete one candidate a direct read found absent. Every doubt refuses
     * and leaves the row. */
    confirmInventoryDeletion(input: InventoryDeletion): Result {
      const deletion = checkedDeletion(input);
      const { item, scanBoundaryId } = deletion;
      const partition = checkSourcePartition(deletion.partition);
      return mutate(partition, [], (tx) => {
        const live = liveScan(tx, deletion);
        if (!live.ok) return live;
        if (!live.scan.complete) return refuse("stale-revision");
        const row = readRow(tx, partition, item);
        if (!row) {
          const marker = latestEvent(tx, partition, "inventory-deletion", item);
          return marker?.body.scanBoundaryId === scanBoundaryId
            ? unchanged
            : refuse("stale-evidence");
        }
        if (!provesAbsence(tx, live.scan, deletion))
          return refuse("stale-evidence");
        removeItem(tx, row, deletion);
        return changed;
      });
    },
  };
}
