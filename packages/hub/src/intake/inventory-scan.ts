// Scope: the Hub-run inventory scan (OP-SRC-08, Mode A). It enumerates one
// scope page by page through governed reads. Only a whole enumeration may
// nominate rows, and only a direct read of each one may remove it.
import { randomBytes } from "node:crypto";
import type {
  CoverageGapReason,
  InventoryCandidate,
  InventoryScope,
  StorageRefusal,
} from "../storage/index.ts";
import { inventoryTarget } from "../storage/index.ts";
import { notifyWork, type WorkNotice } from "./drain.ts";
import type { SourceReader } from "./read.ts";
import type { RefreshStorage, SourceRefresher } from "./refresh.ts";
import type { SourceScope } from "./scope.ts";
import type { StoragePort } from "./storage-port.ts";
import { scopeNamespace } from "./targets.ts";

export type ScanStorage = StoragePort<
  | "startInventoryScan"
  | "recordInventoryPage"
  | "inventoryDeletionCandidates"
  | "confirmInventoryDeletion"
> &
  RefreshStorage;

export interface InventoryScanOptions extends WorkNotice {
  readonly storage: ScanStorage;
  readonly readers: readonly SourceReader[];
  readonly scope: SourceScope;
  readonly refresher: SourceRefresher;
}

export interface ScanRequest {
  readonly partition: string;
  readonly scope: InventoryScope;
  readonly signal?: AbortSignal;
}

export type ScanResult =
  | {
      readonly kind: "completed";
      readonly scanBoundaryId: string;
      readonly pages: number;
      /** Items a direct read confirmed absent. */
      readonly deleted: readonly string[];
      /** Candidates whose row stays, because nothing proved them gone. */
      readonly kept: readonly string[];
    }
  /** The enumeration did not finish, so no row was touched. */
  | { readonly kind: "interrupted"; readonly reason: CoverageGapReason }
  | { readonly kind: "refused"; readonly code: StorageRefusal };

const MAX_PAGES = 1_000;
const CANDIDATE_PAGE = 100;

/** Why the storage ended a scan, as the reason of the gap it leaves. A refusal
 * that says nothing about the scan itself has none. */
const ENDED: Partial<Record<StorageRefusal, CoverageGapReason>> = {
  "scan-boundary-expired": "deadline-passed",
  "grant-stale": "outside-scope",
  "stale-revision": "incomplete-read",
  "revision-conflict": "incomplete-read",
};

export function createInventoryScanner(options: InventoryScanOptions) {
  const { storage, refresher, nowMs } = options;

  async function interrupted(
    { partition, scope }: ScanRequest,
    reason: CoverageGapReason,
    holdUntilAtMs: number | null = null,
  ): Promise<ScanResult> {
    const decision = await storage.recordCoverageGap({
      partition,
      target: inventoryTarget(scope),
      reason,
      holdUntilAtMs,
      observedAtMs: nowMs(),
    });
    return decision.ok
      ? { kind: "interrupted", reason }
      : { kind: "refused", code: decision.code };
  }

  async function ended(
    request: ScanRequest,
    code: StorageRefusal,
  ): Promise<ScanResult> {
    const reason = ENDED[code];
    return reason === undefined
      ? { kind: "refused", code }
      : await interrupted(request, reason);
  }

  /** Record every page of the scope. Answers the page count, or how the scan
   * ended before the last page. */
  async function enumerate(
    request: ScanRequest,
    reader: SourceReader,
    scanBoundaryId: string,
  ): Promise<number | ScanResult> {
    const { partition, scope, signal } = request;
    let cursor: string | null = null;
    for (let pageSeq = 1; pageSeq <= MAX_PAGES; pageSeq += 1) {
      const page = await reader.list(partition, scope, cursor, signal);
      if (!page.ok) {
        const { code, holdUntilAtMs } = page.failure;
        return await interrupted(request, code, holdUntilAtMs);
      }
      const { authorityGeneration, presentIds, next } = page.value;
      const decision = await storage.recordInventoryPage({
        partition,
        scanBoundaryId,
        grantRevision: authorityGeneration,
        pageSeq,
        ...(next === null ? { totalPages: pageSeq } : {}),
        complete: next === null,
        presentIds: [...new Set(presentIds)],
        nowMs: nowMs(),
      });
      if (!decision.ok) return await ended(request, decision.code);
      if (next === null) return pageSeq;
      cursor = next;
    }
    return await interrupted(request, "incomplete-read");
  }

  /** Read one candidate directly. Only an answer that shows its repository or
   * team without the item removes the row; any other keeps it. */
  async function confirm(
    { partition, signal }: ScanRequest,
    reader: SourceReader,
    scanBoundaryId: string,
    { item, target }: InventoryCandidate,
  ): Promise<boolean> {
    const captured = await storage.captureSourceTarget({ partition, target });
    const answer = await reader.read({ partition, target }, signal);
    if (!answer.ok || answer.value.kind === "found") {
      await refresher.settle(captured, answer);
      return false;
    }
    const decision = await storage.confirmInventoryDeletion({
      partition,
      item,
      scanBoundaryId,
      grantRevision: answer.value.authorityGeneration,
      captured,
      verifiedAtMs: nowMs(),
      nowMs: nowMs(),
    });
    return decision.ok;
  }

  async function removeConfirmed(
    request: ScanRequest,
    reader: SourceReader,
    scanBoundaryId: string,
  ) {
    const deleted: string[] = [];
    const kept: string[] = [];
    let after: string | undefined;
    for (;;) {
      const candidates = await storage.inventoryDeletionCandidates(
        request.partition,
        scanBoundaryId,
        CANDIDATE_PAGE,
        after,
      );
      for (const candidate of candidates) {
        // A cancelled scan asks nothing more, so the rest of the rows stay.
        const gone =
          !request.signal?.aborted &&
          (await confirm(request, reader, scanBoundaryId, candidate));
        (gone ? deleted : kept).push(candidate.item);
      }
      if (candidates.length < CANDIDATE_PAGE) return { deleted, kept };
      after = candidates.at(-1)?.item;
    }
  }

  return {
    /** Scan one scope once. The boundary is new and is never reused. */
    async scan(request: ScanRequest): Promise<ScanResult> {
      const { partition, scope } = request;
      const namespace = scopeNamespace(scope);
      const reader = options.readers.find((candidate) =>
        candidate.subjectOf(partition, namespace),
      );
      const subject = reader?.subjectOf(partition, namespace);
      if (!reader || !subject)
        return await interrupted(request, "outside-scope");
      const served = await options.scope.check(subject);
      if (served.kind !== "served")
        return await interrupted(
          request,
          served.kind === "outside" ? "outside-scope" : "scope-unverified",
        );
      const scanBoundaryId = randomBytes(16).toString("hex");
      const started = await storage.startInventoryScan({
        partition,
        scope,
        scanBoundaryId,
        grantRevision: served.authorityGeneration,
        nowMs: nowMs(),
      });
      if (!started.ok) return await ended(request, started.code);
      const pages = await enumerate(request, reader, scanBoundaryId);
      if (typeof pages !== "number") return pages;
      const outcome = await removeConfirmed(request, reader, scanBoundaryId);
      await notifyWork(options, partition);
      return { kind: "completed", scanBoundaryId, pages, ...outcome };
    },
  };
}
