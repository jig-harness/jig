// Scope: the Hub-run inventory scan (OP-SRC-08, Mode A). It enumerates one
// scope page by page through governed reads. Only a whole enumeration may
// nominate rows, and only a direct read of each one may remove it. The rows a
// connector's scan missed are asked about the same way.
import { randomBytes } from "node:crypto";
import type {
  CapturedTarget,
  CoverageGapReason,
  InventoryCandidate,
  InventoryScope,
  StorageRefusal,
} from "../storage/index.ts";
import { inventoryTarget } from "../storage/index.ts";
import { reportReadFailure } from "./defect.ts";
import { notifyWork, type WorkNotice } from "./drain.ts";
import { type ReadFirst, readAllFirst } from "./read-first.ts";
import { ENDS_PASS } from "./issue-listing.ts";
import type { ReadOutcome, SourceReader, TargetAnswer } from "./read.ts";
import type { RefreshStorage, SourceRefresher } from "./refresh.ts";
import type { SourceScope } from "./scope.ts";
import type { StoragePort } from "./storage-port.ts";
import { issueTarget, pullTarget, scopeNamespace } from "./targets.ts";

export type ScanStorage = StoragePort<
  | "startInventoryScan"
  | "recordInventoryPage"
  | "settleInventoryScan"
  | "inventoryDeletionCandidates"
  | "confirmInventoryDeletion"
> &
  RefreshStorage;

export interface InventoryScanOptions extends WorkNotice {
  readonly storage: ScanStorage;
  readonly readers: readonly SourceReader[];
  readonly scope: SourceScope;
  readonly refresher: SourceRefresher;
  readonly readFirst?: ReadFirst | undefined;
}

export interface ScanRequest {
  readonly partition: string;
  readonly scope: InventoryScope;
  readonly signal?: AbortSignal;
  /** Reconcile an open GitHub inventory and read its current facts. */
  readonly refreshOpen?: Set<string>;
  /** After a whole scan, read every open item too. */
  readonly readOpen?: boolean;
}

/** A scan under way. */
interface RunningScan extends ScanRequest {
  /** The pulls that were read ahead of others meanwhile. It saves a second read
   * of one that the listing names, and says of no other whether it is gone. */
  readonly readAhead: Set<string>;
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
  /** The scan stopped early. Without `deleted` it never saw the whole scope and
   * touched no row. With it, every missing row was marked and these were
   * removed, each after its own direct read. */
  | {
      readonly kind: "interrupted";
      readonly reason: CoverageGapReason;
      /** When the source can answer again, if the failure named it. */
      readonly holdUntilAtMs?: number;
      readonly deleted?: readonly string[];
    }
  | {
      readonly kind: "refused";
      readonly code: StorageRefusal;
      readonly deleted?: readonly string[];
    };

/** A scan whose last page is recorded. */
interface Enumerated {
  readonly scanBoundaryId: string;
  readonly pages: number;
  /** The grant a connector's boundary was issued under. The Hub's own scan acts
   * under the authority each direct read proves. */
  readonly grantRevision?: number;
}

/** A connector listed the whole scope. The Hub has yet to ask about the rows
 * it missed. */
export interface EnumeratedScan extends ScanRequest, Enumerated {
  readonly grantRevision: number;
}

/** A scan that stopped before its end. */
type Stopped = Exclude<ScanResult, { readonly kind: "completed" }>;

/** Settle the rows a complete scan missed, part by part. Answers the refusal
 * that ended it early, if one did. A later call goes on from there. */
export async function settleScan(
  storage: StoragePort<"settleInventoryScan">,
  scan: { readonly partition: string; readonly scanBoundaryId: string },
  nowMs: () => number,
  signal?: AbortSignal,
): Promise<StorageRefusal | undefined> {
  const { partition, scanBoundaryId } = scan;
  while (!signal?.aborted) {
    const decision = await storage.settleInventoryScan({
      partition,
      scanBoundaryId,
      nowMs: nowMs(),
    });
    if (!decision.ok) return decision.code;
    if (!decision.changed) return undefined;
  }
  return undefined;
}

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
  ): Promise<Stopped> {
    const decision = await storage.recordCoverageGap({
      partition,
      target: inventoryTarget(scope),
      reason,
      holdUntilAtMs,
      observedAtMs: nowMs(),
    });
    return decision.ok
      ? {
          kind: "interrupted",
          reason,
          ...(holdUntilAtMs === null ? {} : { holdUntilAtMs }),
        }
      : { kind: "refused", code: decision.code };
  }

  async function ended(
    request: ScanRequest,
    code: StorageRefusal,
  ): Promise<Stopped> {
    const reason = ENDED[code];
    return reason === undefined
      ? { kind: "refused", code }
      : await interrupted(request, reason);
  }

  /** Let pulls that wait for their first full read go before the next one. */
  async function readFirst({
    partition,
    scope,
    signal,
    readAhead,
  }: RunningScan): Promise<void> {
    if (scope.kind !== "pulls") return;
    for (const read of await readAllFirst(options.readFirst, partition, signal))
      readAhead.add(read);
  }

  /** Read what is named now. An item that cannot be read leaves its own gap,
   * and only a reason that meets every other one too ends the scan. */
  async function refreshPresent(
    request: RunningScan,
    ids: readonly string[],
  ): Promise<Stopped | undefined> {
    const { partition, scope, signal, refreshOpen } = request;
    if (!refreshOpen) return undefined;
    for (const id of ids) {
      if (signal?.aborted) return { kind: "interrupted", reason: "cancelled" };
      const target =
        scope.kind === "pulls"
          ? pullTarget(Number(id))
          : issueTarget(scope.namespace, id);
      await readFirst(request);
      if (request.readAhead.has(target)) refreshOpen.add(target);
      if (refreshOpen.has(target)) continue;
      const result = await refresher.refresh({ partition, target }, signal);
      if (result.kind === "refused") return await ended(request, result.code);
      if (result.kind === "unread" && ENDS_PASS.includes(result.reason))
        return await interrupted(request, result.reason, result.holdUntilAtMs);
      refreshOpen.add(target);
    }
    return undefined;
  }

  async function failedPage(
    request: ScanRequest,
    failure: Extract<ReadOutcome<unknown>, { ok: false }>["failure"],
  ) {
    reportReadFailure(
      options.onDefect,
      request.partition,
      request.scope,
      failure,
    );
    return await interrupted(request, failure.code, failure.holdUntilAtMs);
  }

  /** Read every open item. One whose delivery was lost has no row yet, so no
   * other read would ask about it. */
  async function readOpenItems(
    request: RunningScan,
    reader: SourceReader,
  ): Promise<Stopped | undefined> {
    const { partition, scope, signal } = request;
    const refreshOpen = new Set<string>();
    let cursor: string | null = null;
    for (let seq = 1; seq <= MAX_PAGES; seq += 1) {
      const page = await reader.list(partition, scope, cursor, signal, true);
      if (!page.ok) return await failedPage(request, page.failure);
      const { presentIds, next } = page.value;
      const open = { ...request, refreshOpen };
      const stopped = await refreshPresent(open, presentIds);
      if (stopped || next === null) return stopped;
      cursor = next;
    }
    return await interrupted(request, "incomplete-read");
  }

  /** Record every page of the scope. Answers the page count, or how the scan
   * ended before the last page. */
  async function enumerate(
    request: RunningScan,
    reader: SourceReader,
    scanBoundaryId: string,
  ): Promise<number | Stopped> {
    const { partition, scope, signal, refreshOpen } = request;
    let cursor: string | null = null;
    for (let pageSeq = 1; pageSeq <= MAX_PAGES; pageSeq += 1) {
      const page = await reader.list(
        partition,
        scope,
        cursor,
        signal,
        refreshOpen !== undefined,
      );
      if (!page.ok) return await failedPage(request, page.failure);
      const { authorityGeneration, presentIds, next } = page.value;
      const stopped = await refreshPresent(request, presentIds);
      if (stopped) return stopped;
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

  /** The row stays. Commit what its direct read found, or the gap that read
   * leaves, and answer why the scan cannot go on, if it cannot. */
  async function keepRow(
    request: ScanRequest,
    captured: CapturedTarget,
    answer: ReadOutcome<TargetAnswer>,
  ): Promise<false | Stopped> {
    const settled = await refresher.settle(captured, answer);
    if (settled?.kind === "refused") return await ended(request, settled.code);
    // The next read would only meet the same spent quota.
    return settled?.kind === "unread" &&
      (request.refreshOpen
        ? ENDS_PASS.includes(settled.reason)
        : settled.reason === "quota-wait")
      ? await interrupted(request, settled.reason, settled.holdUntilAtMs)
      : false;
  }

  /** Read one candidate directly. Only an answer that shows its repository or
   * team without the item removes the row; any other keeps it. Answers whether
   * the row is gone, or why no other candidate can be decided either. */
  async function confirm(
    request: RunningScan,
    reader: SourceReader,
    { scanBoundaryId, grantRevision }: Enumerated,
    { item, target }: InventoryCandidate,
  ): Promise<boolean | Stopped> {
    const { partition, signal } = request;
    if (request.refreshOpen?.has(target)) return false;
    await readFirst(request);
    const captured = await storage.captureSourceTarget({ partition, target });
    const answer = await reader.read({ partition, target }, signal);
    if (!answer.ok || answer.value.kind === "found")
      return await keepRow(request, captured, answer);
    const decision = await storage.confirmInventoryDeletion({
      partition,
      item,
      scanBoundaryId,
      grantRevision: grantRevision ?? answer.value.authorityGeneration,
      captured,
      verifiedAtMs: nowMs(),
      nowMs: nowMs(),
    });
    // A newer delivery or row keeps the item, and says nothing about others.
    if (decision.ok || decision.code === "stale-evidence") return decision.ok;
    return await ended(request, decision.code);
  }

  /** Ask about every row the whole enumeration missed. A refusal, a spent quota
   * or a cancelled signal ends that early, and then the result says so. */
  async function removeConfirmed(
    request: RunningScan,
    reader: SourceReader,
    enumerated: Enumerated,
  ): Promise<ScanResult> {
    const { scanBoundaryId, pages } = enumerated;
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
        if (request.signal?.aborted)
          return { ...(await interrupted(request, "cancelled")), deleted };
        const gone = await confirm(request, reader, enumerated, candidate);
        if (typeof gone !== "boolean") return { ...gone, deleted };
        request.refreshOpen?.add(candidate.target);
        (gone ? deleted : kept).push(candidate.item);
      }
      if (candidates.length < CANDIDATE_PAGE)
        return { kind: "completed", scanBoundaryId, pages, deleted, kept };
      after = candidates.at(-1)?.item;
    }
  }

  /** The reader of one scope, while its registry binds the scope here. */
  async function servedBy(request: ScanRequest) {
    const { partition, scope } = request;
    const namespace = scopeNamespace(scope);
    const reader = options.readers.find((candidate) =>
      candidate.subjectOf(partition, namespace),
    );
    const subject = reader?.subjectOf(partition, namespace);
    if (!reader || !subject) return "outside-scope";
    const served = await options.scope.check(subject);
    if (served.kind !== "served")
      return served.kind === "outside" ? "outside-scope" : "scope-unverified";
    return { reader, authorityGeneration: served.authorityGeneration };
  }

  return {
    /** Scan one scope once. The boundary is new and is never reused. */
    async scan(asked: ScanRequest): Promise<ScanResult> {
      const request = { ...asked, readAhead: new Set<string>() };
      const { partition, scope } = request;
      const served = await servedBy(request);
      if (typeof served === "string") return await interrupted(request, served);
      const { reader, authorityGeneration } = served;
      const scanBoundaryId = randomBytes(16).toString("hex");
      const started = await storage.startInventoryScan({
        partition,
        scope,
        scanBoundaryId,
        grantRevision: authorityGeneration,
        nowMs: nowMs(),
      });
      if (!started.ok) return await ended(request, started.code);
      const pages = await enumerate(request, reader, scanBoundaryId);
      if (typeof pages !== "number") return pages;
      const refused = await settleScan(
        storage,
        { partition, scanBoundaryId },
        nowMs,
        request.signal,
      );
      if (refused !== undefined) return await ended(request, refused);
      const enumerated = { scanBoundaryId, pages };
      const result = await removeConfirmed(request, reader, enumerated);
      const stopped =
        result.kind === "completed" && request.readOpen
          ? await readOpenItems(request, reader)
          : undefined;
      await notifyWork(options, partition);
      return stopped ?? result;
    },

    /** Ask the source about every row a connector's complete scan missed. A
     * source this Hub cannot read answers nothing, so its rows stay marked. */
    async confirmMissing(scan: EnumeratedScan): Promise<void> {
      const served = await servedBy(scan);
      if (typeof served === "string") return;
      const request = { ...scan, readAhead: new Set<string>() };
      await removeConfirmed(request, served.reader, scan);
      await notifyWork(options, scan.partition);
    },
  };
}
