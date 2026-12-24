// Scope: inventory scans, run by the Hub itself or by an enrolled connector.
// A scan only nominates rows it did not see: each deletion also needs the whole
// contiguous enumeration, a live boundary, a row no newer than the baseline and
// either a direct read that found it absent or a snapshot its provider signed.
import type {
  IntakeAcceptedReply,
  IntakeInventoryBoundaryReply,
} from "@jig/protocol/contract";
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
import type { ConnectorRequest, ConnectorWriter } from "./connector-write.ts";
import { readEnrollment } from "./enrollment-records.ts";
import { keepRepository } from "./measurement/boundary.ts";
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
  ConnectorInventoryPage,
  ConnectorScanStart,
  InventoryCandidate,
  InventoryDeletion,
  InventoryPage,
  InventoryScan,
  InventoryScanStart,
  InventoryScope,
  InventorySettling,
} from "./source-model.ts";
import {
  checkedCapture,
  closeGap,
  latestWatermark,
  settleAbsence,
} from "./source-reads.ts";
import {
  decodeRow,
  type ItemRow,
  readRow,
  type StoredRow,
  UNVERIFIED_KEY,
  writeRow,
} from "./source-row.ts";
import { checkSourcePartition } from "./source.ts";

/** A boundary lives 15 minutes from its issue. Nothing extends it. */
const BOUNDARY_LIFETIME_MS = 15 * 60_000;
const MAX_PAGE_IDS = 500;
const MAX_SCAN_PAGES = 1_000;
/** What one write changes of the rows a scan missed, in bytes of the recovery
 * log. The log keeps every changed row in the entry of its write, and an entry
 * past the log's own limit pauses the Hub. The contract bounds what one item
 * holds, so a row always fits by itself. */
const SETTLED_ROWS = 200;
const SETTLED_BYTES = 8 * 1024 * 1024;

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

/** Whose scan this is: a connector's host, or the Hub's own. */
function storedIssuer(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return storedIdentifier(value);
  throw new HubStorageError("invalid-database", "invalid stored scan issuer");
}

function storedSettling(value: unknown): InventorySettling | null {
  if (value === null || value === undefined) return null;
  if (value === "mark" || value === "remove") return value;
  throw new HubStorageError("invalid-database", "invalid stored scan state");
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
    issuedTo: storedIssuer(body.issuedTo),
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
    settling: storedSettling(body.settling),
  };
}

/** The connector still holds the very grant its scan was issued under. */
function issuerHolds(db: Queries, scan: InventoryScan, nowMs: number) {
  if (scan.issuedTo === null) return true;
  const enrollment = readEnrollment(db, scan.issuedTo);
  return (
    enrollment?.status === "active" &&
    enrollment.grantRevision === scan.grantRevision &&
    enrollment.grantExpiresAtMs > nowMs
  );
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
  if (
    scan.grantRevision !== input.grantRevision ||
    !issuerHolds(db, scan, input.nowMs)
  )
    return refuse("grant-stale");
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

/** Whether a scan of the same scope that began later is complete. What it saw
 * is newer, so this one no longer says anything about a row. */
function isSuperseded(tx: Queries, scan: InventoryScan): boolean {
  return !!first(
    tx,
    sql`SELECT 1 FROM event_record WHERE p=${scan.partition} AND family='inventory-scan'
      AND binding=${canonicalJson({ ...scan.scope })} AND entity<>${scan.scanBoundaryId}
      AND json_extract(body,'$.completedAtMs') IS NOT NULL
      AND json_extract(body,'$.baselineEvidenceRevision')>${scan.baselineEvidenceRevision}`,
  );
}

/** What one stored row takes in a recovery entry: JSON text within JSON text,
 * next to the names of its table and images. */
function loggedSize(stored: object): number {
  const cells = Object.values(stored).map((cell: unknown) =>
    typeof cell === "bigint" ? Number(cell) : cell,
  );
  return Buffer.byteLength(JSON.stringify(JSON.stringify(cells))) + 64;
}

/** What settling a row adds to the recovery entry. A mark logs the row before
 * and after. A removal logs it once with all that goes with it, each link again
 * in the event that retracts it, and the history kept of the item before and
 * after it is given the repository. */
function settledSize(
  tx: Queries,
  stored: StoredRow,
  removalBoundary: string | undefined,
): number {
  if (removalBoundary === undefined) return 2 * loggedSize(stored);
  const { p, item } = stored;
  const facets = tx.all<object>(
    sql`SELECT * FROM item_facet WHERE p=${p} AND item=${item}`,
  );
  const links = tx.all<object>(
    sql`SELECT * FROM item_edge WHERE p=${p} AND item=${item}`,
  );
  const history = tx.all<object>(
    sql`SELECT * FROM observation WHERE p=${p} AND source='tracker-history' AND binding=${item}`,
  );
  // Size the variable fields in the deletion marker, invalidation, both
  // images of the source fence and a possible coverage-gap closure. Reserve
  // room in each row for its bounded fields, including the marker's digest.
  const marker =
    loggedSize([p, item, removalBoundary, JSON.stringify(removalBoundary)]) +
    384;
  const invalidation = loggedSize([p, item, JSON.stringify(item)]) + 96;
  const fence = 2 * (loggedSize([p, item]) + 16);
  const gap = loggedSize([p, item, item]) + 192;
  return [stored, ...facets, ...links, ...links, ...history, ...history]
    .map(loggedSize)
    .reduce((total, size) => total + size, marker + invalidation + fence + gap);
}

/** Settle a bounded part of what a complete scan says about its scope: remove
 * or mark the rows it missed, and unmark those it saw. A mark is not a fact,
 * so the evidence revision stays. Answers whether nothing is left. */
function settleRows(
  tx: Queries,
  scan: InventoryScan,
  settling: InventorySettling,
  verifiedAtMs: number,
): boolean {
  if (isSuperseded(tx, scan)) return true;
  const { rows, sourceId } = scopeSql(scan.scope);
  const mark = sql`json_extract(i.presence,${`$.${UNVERIFIED_KEY}`})`;
  const missed = tx.all<StoredRow>(
    sql`SELECT i.* FROM source_item AS i WHERE ${unseen(scan)}
      AND ${settling === "remove" ? sql`1` : sql`${mark} IS NULL`}
      ORDER BY i.item LIMIT ${SETTLED_ROWS}`,
  );
  const seen = tx.all<StoredRow>(
    sql`SELECT i.* FROM source_item AS i WHERE i.p=${scan.partition} AND ${rows}
      AND ${mark} IS NOT NULL AND ${sourceId} IN (${presentIds(scan)})
      ORDER BY i.item LIMIT ${SETTLED_ROWS - missed.length}`,
  );
  const write = (stored: StoredRow, unverified: boolean) => {
    const row = decodeRow(stored);
    writeRow(tx, { ...row, unverified }, row.evidenceRevision);
  };
  let bytes = 0;
  for (const [index, stored] of [...missed, ...seen].entries()) {
    const removes = settling === "remove" && index < missed.length;
    bytes += settledSize(tx, stored, removes ? scan.scanBoundaryId : undefined);
    if (index > 0 && bytes > SETTLED_BYTES) return false;
    if (removes) removeUnattested(tx, scan, decodeRow(stored), verifiedAtMs);
    else write(stored, index < missed.length);
  }
  return missed.length + seen.length < SETTLED_ROWS;
}

function checkPage(input: Omit<InventoryPage, "nowMs">): StoredPage {
  const pageSeq = safeInteger(input.pageSeq, "page sequence", 1);
  const complete = input.complete === true;
  // The last page a scan may have has to end it, so that none starts in vain.
  if (
    Math.max(pageSeq, input.totalPages ?? 1) > MAX_SCAN_PAGES ||
    (pageSeq === MAX_SCAN_PAGES && !complete)
  )
    invalid("a scan has at most 1,000 pages");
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
    complete,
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
    | "issuedTo"
    | "baselineEvidenceRevision"
    | "issuedAtMs"
    | "expiresAtMs"
    | "completedAtMs"
    | "settling"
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
      issuedTo: boundary.issuedTo,
      baselineEvidenceRevision: boundary.baselineEvidenceRevision,
      issuedAtMs: boundary.issuedAtMs,
      expiresAtMs: boundary.expiresAtMs,
      completedAtMs: boundary.completedAtMs,
      settling: boundary.settling,
    },
  });
}

/** Whether this direct read settles that the item is gone. A later whole scan
 * may have seen it since this one began. */
function provesAbsence(
  tx: Queries,
  scan: InventoryScan,
  input: InventoryDeletion,
): boolean {
  return (
    !isSuperseded(tx, scan) &&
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
function removeItem(
  tx: Queries,
  row: ItemRow,
  input: Omit<InventoryDeletion, "captured" | "nowMs">,
) {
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
  keepRepository(tx, partition, item);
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
  settleAbsence(tx, { partition, target: item }, verifiedAtMs);
}

/** The digest of every page in order, as a provider signs it: the digests of
 * the pages in their `sha256:` form, one after the other. */
function pageChainDigest(
  tx: Queries,
  { partition, scanBoundaryId }: InventoryScan,
): string {
  const encode = (text: string) => digestBytes(new TextEncoder().encode(text));
  const pages = tx.all<StoredEvent>(
    sql`SELECT revision,occurred_ms,body FROM event_record WHERE p=${partition}
      AND family='inventory-page' AND entity=${scanBoundaryId} ORDER BY revision`,
  );
  return encode(
    pages
      .map((row) => {
        const { pageSeq, presentIds } = storedPage(decodeEvent(row));
        return encode(canonicalJson({ scanBoundaryId, pageSeq, presentIds }));
      })
      .join(""),
  );
}

/** The snapshot must describe these very pages under this boundary. */
function checkSnapshot(
  tx: Queries,
  scan: InventoryScan,
  snapshot: NonNullable<ConnectorInventoryPage["snapshot"]>,
) {
  if (
    snapshot.baselineEvidenceRevision !== scan.baselineEvidenceRevision ||
    snapshot.pageChainDigest !== pageChainDigest(tx, scan)
  )
    invalid("the snapshot does not describe this scan");
}

/** Remove a row that a provider's signed snapshot of the whole scope leaves
 * out. */
function removeUnattested(
  tx: Queries,
  { partition, scanBoundaryId, grantRevision }: InventoryScan,
  row: ItemRow,
  verifiedAtMs: number,
) {
  removeItem(tx, row, {
    partition,
    item: row.item,
    scanBoundaryId,
    grantRevision,
    verifiedAtMs,
  });
}

/** Issue a boundary whose baseline is this very write. */
function issueScan(
  tx: Queries,
  input: InventoryScanStart & { readonly issuedTo: string | null },
): InventoryScan {
  const { partition, scope, scanBoundaryId, grantRevision, issuedTo, nowMs } =
    input;
  const boundary = {
    partition,
    scope,
    scanBoundaryId,
    grantRevision,
    issuedTo,
    baselineEvidenceRevision: decidingRevision(tx, partition),
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + BOUNDARY_LIFETIME_MS,
  };
  const started = { ...boundary, settling: null };
  appendScan(tx, { ...started, completedAtMs: null }, nowMs);
  return { ...started, ...scanProgress(undefined, null) };
}

/** Keep one page of a live scan. Only the page that completes the enumeration
 * changes any row: it marks the ones the whole scan missed, or removes them if
 * the provider signed the snapshot. What one write cannot take is left to
 * `settleInventoryScan`. */
function receivePage(
  tx: Queries,
  scan: InventoryScan,
  page: StoredPage,
  nowMs: number,
  snapshot?: ConnectorInventoryPage["snapshot"],
) {
  const { partition, scanBoundaryId } = scan;
  const received = receivedPage(tx, scan, page.pageSeq);
  if (received) {
    // A page that names no total was kept with the one known by then.
    const totalPages = page.totalPages ?? received.totalPages;
    return canonicalJson({ ...received }) ===
      canonicalJson({ ...page, totalPages })
      ? unchanged
      : refuse("revision-conflict");
  }
  if (!followsScan(scan, page)) return refuse("stale-revision");
  appendEvent(tx, {
    partition,
    family: "inventory-page",
    entity: scanBoundaryId,
    binding: canonicalJson({ ...scan.scope }),
    occurredAtMs: nowMs,
    body: {
      totalPages: page.totalPages ?? scan.totalPages,
      complete: page.complete,
      presentIds: page.presentIds,
    },
  });
  if (page.complete) {
    if (snapshot) checkSnapshot(tx, scan, snapshot);
    const settling = snapshot ? "remove" : "mark";
    const settled = settleRows(tx, scan, settling, nowMs);
    appendScan(
      tx,
      { ...scan, completedAtMs: nowMs, settling: settled ? null : settling },
      nowMs,
    );
    closeGap(tx, { partition, target: inventoryTarget(scan.scope) }, nowMs);
  }
  return changed;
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
        issueScan(tx, {
          partition,
          scope,
          scanBoundaryId,
          grantRevision,
          issuedTo: null,
          nowMs: issuedAtMs,
        });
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
        return receivePage(tx, live.scan, page, nowMs);
      });
    },

    /** Settle the next part of the rows a complete scan missed. Answers
     * `unchanged` once nothing is left. The scan was complete in time, so its
     * boundary may have ended since. */
    settleInventoryScan(input: {
      readonly partition: string;
      readonly scanBoundaryId: string;
      readonly nowMs: number;
    }): Result {
      const partition = checkSourcePartition(input.partition);
      const scanBoundaryId = identifier(input.scanBoundaryId);
      const nowMs = safeInteger(input.nowMs, "nowMs");
      return mutate(partition, [], (tx) => {
        const scan = readScan(tx, partition, scanBoundaryId);
        if (!scan) return refuse("not-found");
        const { settling, completedAtMs } = scan;
        if (settling === null || completedAtMs === null) return unchanged;
        if (settleRows(tx, scan, settling, completedAtMs))
          appendScan(tx, { ...scan, settling: null }, nowMs);
        return changed;
      });
    },

    /** The complete scans of a partition that still have something to do: rows
     * to settle, or a live boundary under which the Hub may ask about the rows
     * a connector missed. No later whole scan may have superseded the latter. */
    openInventoryScans(
      partition: string,
      nowMs: number,
    ): readonly InventoryScan[] {
      const p = checkSourcePartition(partition);
      const now = safeInteger(nowMs, "nowMs");
      return readQuery(() =>
        db
          .all<{ entity: string }>(
            sql`SELECT entity FROM event_record AS scan WHERE p=${p} AND family='inventory-scan'
              AND json_extract(body,'$.completedAtMs') IS NOT NULL
              AND (json_extract(body,'$.settling') IS NOT NULL
                OR (json_extract(body,'$.issuedTo') IS NOT NULL
                  AND json_extract(body,'$.expiresAtMs')>${now}))
              AND revision=(SELECT MAX(revision) FROM event_record
                WHERE p=scan.p AND family=scan.family AND entity=scan.entity)
              ORDER BY occurred_ms,entity`,
          )
          .flatMap(({ entity }) => readScan(db, p, entity) ?? [])
          .filter((scan) => scan.settling !== null || !isSuperseded(db, scan)),
      );
    },

    /** Rows a complete scan missed, in item order, unless a later whole scan of
     * the scope superseded it. Pass the last item as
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
        if (!scan?.complete || isSuperseded(db, scan)) return [];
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
      return mutate(partition, ["directory"], (tx) => {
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

/** The scans of enrolled connectors. Each request is one keyed write, so a
 * repeated start returns the first boundary with its first expiry. */
export function connectorScanOperations(write: ConnectorWriter) {
  return {
    async startConnectorScan(
      request: ConnectorRequest,
      input: ConnectorScanStart,
      checkGrant: () => void,
    ) {
      const partition = checkSourcePartition(input.partition);
      const scope = checkScope(partition, input.scope);
      const scanBoundaryId = identifier(input.scanBoundaryId);
      const { source, grantRevision } = input;
      return await write<IntakeInventoryBoundaryReply["payload"]>({
        operation: "OP-SRC-08",
        replyKind: "intake.inventory.boundary",
        partition,
        request,
        checkGrant,
        decide(tx, nowMs) {
          const scan = issueScan(tx, {
            partition,
            scope,
            scanBoundaryId,
            grantRevision: safeInteger(grantRevision, "grant revision", 1),
            issuedTo: request.hostId,
            nowMs,
          });
          const { baselineEvidenceRevision, issuedAtMs, expiresAtMs } = scan;
          return {
            ok: true,
            payload: {
              scanBoundaryId,
              ...source,
              grantRevision,
              baselineEvidenceRevision,
              issuedAtMs,
              expiresAtMs,
              maxPageItems: MAX_PAGE_IDS,
            },
          };
        },
      });
    },

    async recordConnectorPage(
      request: ConnectorRequest,
      input: ConnectorInventoryPage,
      checkGrant: () => void,
    ) {
      const partition = checkSourcePartition(input.partition);
      identifier(input.scanBoundaryId);
      const page = checkPage(input);
      return await write<IntakeAcceptedReply["payload"]>({
        operation: "OP-SRC-08",
        replyKind: "intake.accepted",
        partition,
        request,
        checkGrant,
        decide(tx, nowMs) {
          const live = liveScan(tx, { ...input, nowMs });
          if (!live.ok) return live;
          // Another host's boundary is not this one's to fill.
          if (live.scan.issuedTo !== request.hostId) return refuse("not-found");
          const kept = receivePage(tx, live.scan, page, nowMs, input.snapshot);
          return kept.ok
            ? {
                ok: true,
                payload: {
                  acceptedCount: page.presentIds.length,
                  ignoredStaleCount: 0,
                  assignedEvidenceRevisions: [],
                  recordedAtMs: nowMs,
                },
              }
            : kept;
        },
      });
    },
  };
}
