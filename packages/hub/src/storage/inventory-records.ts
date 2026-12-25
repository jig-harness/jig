// Scope: how an inventory scan is stored: its boundary and its pages, as events
// of the source partition it scans.
import {
  HubStorageError,
  identifier,
  type Queries,
  safeInteger,
  storedIdentifier,
  storedInteger,
} from "./connection.ts";
import { sql } from "drizzle-orm/sql";
import { canonicalJson } from "./records.ts";
import {
  appendEvent,
  decodeEvent,
  latestEvent,
  type SourceEvent,
  type StoredEvent,
} from "./source-events.ts";
import type {
  InventoryRest,
  InventoryScan,
  InventoryScope,
  InventorySettling,
} from "./source-model.ts";
import { checkSourcePartition } from "./source.ts";

/** A boundary lives 15 minutes from its issue. Nothing extends it. */
export const BOUNDARY_LIFETIME_MS = 15 * 60_000;

/** The longest cursor of a source that is kept. */
const MAX_CURSOR = 4_096;

export function invalid(reason: string): never {
  throw new HubStorageError("invalid-input", reason);
}

/** A tracker partition holds issues and a repository partition holds pulls. */
export function checkScope(
  partition: string,
  scope: InventoryScope,
): InventoryScope {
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

/** Which scan a step is about, and when it is taken. */
export function checkScanStep(input: {
  readonly partition: string;
  readonly scanBoundaryId: string;
  readonly nowMs: number;
}) {
  return {
    partition: checkSourcePartition(input.partition),
    scanBoundaryId: identifier(input.scanBoundaryId),
    nowMs: safeInteger(input.nowMs, "nowMs"),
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

function isCursor(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === "string" &&
      value.length > 0 &&
      value.length <= MAX_CURSOR)
  );
}

/** A cursor to keep. One that is too long is left out, so that the scan starts
 * over rather than fails. */
export const keptCursor = (value: string | null | undefined) =>
  isCursor(value) ? value : null;

/** An older Hub wrote no such field. */
function storedCursor(value: unknown): string | null {
  if (value === undefined) return null;
  if (isCursor(value)) return value;
  throw new HubStorageError("invalid-database", "invalid stored scan cursor");
}

function storedRest(value: unknown): InventoryRest | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "object" && "step" in value) {
    const { step } = value;
    if (step === "scope" || step === "open")
      return {
        step,
        cursor: storedCursor("cursor" in value ? value.cursor : undefined),
        after: storedCursor("after" in value ? value.after : undefined),
      };
  }
  throw new HubStorageError("invalid-database", "invalid stored scan rest");
}

export interface StoredPage {
  readonly pageSeq: number;
  readonly totalPages: number | null;
  readonly complete: boolean;
  readonly presentIds: readonly string[];
  readonly next: string | null;
}

export function storedPage({ revision, body }: SourceEvent): StoredPage {
  const { totalPages, complete, presentIds, next } = body;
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
    next: storedCursor(next),
  };
}

/** How far the pages received take the enumeration. */
export function scanProgress(
  last: SourceEvent | undefined,
  completedAtMs: unknown,
) {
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

export function readScan(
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
    rest: storedRest(body.rest),
  };
}

export function appendScan(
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
    | "rest"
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
      rest: boundary.rest && { ...boundary.rest },
    },
  });
}

/** Keep one page of a scan as it was received. */
export function appendPage(
  tx: Queries,
  { partition, scanBoundaryId, scope }: InventoryScan,
  { pageSeq: _pageSeq, ...body }: StoredPage,
  occurredAtMs: number,
) {
  appendEvent(tx, {
    partition,
    family: "inventory-page",
    entity: scanBoundaryId,
    binding: canonicalJson({ ...scope }),
    occurredAtMs,
    body,
  });
}

/** Every page of a scan, in order, and when it was received. */
export function receivedPages(
  tx: Queries,
  { partition, scanBoundaryId }: InventoryScan,
): readonly (StoredPage & { readonly receivedAtMs: number })[] {
  return tx
    .all<StoredEvent>(
      sql`SELECT revision,occurred_ms,body FROM event_record WHERE p=${partition}
        AND family='inventory-page' AND entity=${scanBoundaryId} ORDER BY revision`,
    )
    .map((row) => {
      const event = decodeEvent(row);
      return { ...storedPage(event), receivedAtMs: event.occurredAtMs };
    });
}
