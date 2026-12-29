// Scope: the Hub-run inventory scan (OP-SRC-08, Mode A). It enumerates one
// scope page by page through governed reads. Only a whole enumeration may
// nominate rows, and only a direct read of each one may remove it. The rows a
// connector's scan missed are asked about the same way. A scan that is
// interrupted keeps its place, and the next one goes on from there.
import { randomBytes } from "node:crypto";
import type {
  CapturedTarget,
  CoverageGapReason,
  InventoryCandidate,
  InventoryRest,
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
  | "recordListedPulls"
  | "settleInventoryScan"
  | "inventoryDeletionCandidates"
  | "confirmInventoryDeletion"
  | "unfinishedInventoryScan"
  | "renewInventoryScan"
  | "recordInventoryRest"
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
  /** Reconcile an open GitHub inventory and read its current facts. The set
   * notes what was read, so such a scan starts over and keeps no place. */
  readonly refreshOpen?: Set<string>;
  /** After a whole scan of a repository's pulls, read every open one too. */
  readonly readOpen?: boolean;
}

/** A scan under way. */
interface RunningScan extends ScanRequest {
  /** The pulls that were read ahead of others meanwhile. It saves a second read
   * of one that the listing names, and says of no other whether it is gone. */
  readonly readAhead: Set<string>;
  /** Where the next part goes on if this one stops now. */
  readonly place: { rest: InventoryRest };
  /** Keep that place now, for a Hub that dies before the part ends. */
  checkpoint(): Promise<Stopped | undefined>;
}

/** What a part of a scan begins with. A new scan has no page yet. */
interface Part {
  readonly scanBoundaryId: string;
  readonly pages: number;
  /** Whether those pages are the whole scope. */
  readonly complete: boolean;
  readonly cursor: string | null;
  readonly rest: InventoryRest;
}

const BEGINNING: InventoryRest = { step: "scope", cursor: null, after: null };

export type ScanResult =
  | {
      readonly kind: "completed";
      readonly scanBoundaryId: string;
      readonly pages: number;
      /** Items a direct read confirmed absent, in this part of the scan. */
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

/** After one of these the place says nothing any more, or may be what is
 * wrong, so the next scan starts over. */
const STARTS_OVER: ReadonlySet<CoverageGapReason> = new Set([
  "outside-scope",
  "not-visible",
  "invalid-reply",
  "incomplete-read",
  "source-moved",
  "stale-evidence",
  "defect",
]);

const targetOf = (scope: InventoryScope, id: string) =>
  scope.kind === "pulls"
    ? pullTarget(Number(id))
    : issueTarget(scope.namespace, id);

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

  /** Read one item. If it cannot be read it leaves its own gap, and only a
   * reason that meets every other one too ends the scan. */
  async function refreshItem(
    request: RunningScan,
    target: string,
  ): Promise<Stopped | undefined> {
    const { partition, signal } = request;
    const result = await refresher.refresh({ partition, target }, signal);
    if (result.kind === "refused") return await ended(request, result.code);
    return result.kind === "unread" && ENDS_PASS.includes(result.reason)
      ? await interrupted(request, result.reason, result.holdUntilAtMs)
      : undefined;
  }

  /** Keep that these pulls are open, since a read of one may fail or, after a
   * spent quota, never begin. */
  async function keepListed(
    request: ScanRequest,
    ids: readonly string[],
  ): Promise<Stopped | undefined> {
    const { partition, scope } = request;
    if (scope.kind !== "pulls") return undefined;
    const targets = ids.map((id) => targetOf(scope, id));
    const kept = await storage.recordListedPulls(partition, targets, nowMs());
    return kept.ok ? undefined : await ended(request, kept.code);
  }

  /** Read what is named now, but nothing twice in one scan. */
  async function refreshPresent(
    request: RunningScan,
    ids: readonly string[],
  ): Promise<Stopped | undefined> {
    const { scope, signal, refreshOpen, place } = request;
    if (!refreshOpen) return undefined;
    const unkept = await keepListed(request, ids);
    if (unkept) return unkept;
    for (const id of ids) {
      if (signal?.aborted) return { kind: "interrupted", reason: "cancelled" };
      const target = targetOf(scope, id);
      await readFirst(request);
      if (request.readAhead.has(target)) refreshOpen.add(target);
      if (!refreshOpen.has(target)) {
        const stopped = await refreshItem(request, target);
        if (stopped) return stopped;
        refreshOpen.add(target);
      }
      if (place.rest.step === "open") place.rest = { ...place.rest, after: id };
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

  /** Read every open pull. One whose delivery was lost has no row yet, so no
   * other read would ask about it. A later part goes on after the last one
   * that was read. */
  async function readOpenItems(
    request: RunningScan,
    reader: SourceReader,
  ): Promise<Stopped | undefined> {
    const { partition, scope, signal, place } = request;
    const refreshOpen = new Set<string>();
    if (place.rest.step === "scope")
      place.rest = { step: "open", cursor: null, after: null };
    for (let seq = 1; seq <= MAX_PAGES; seq += 1) {
      // A Hub that dies during a page goes on from its start.
      const unkept = await request.checkpoint();
      if (unkept) return unkept;
      const { cursor, after } = place.rest;
      const page = await reader.list(partition, scope, cursor, signal, true);
      if (!page.ok) return await failedPage(request, page.failure);
      const { presentIds, next } = page.value;
      // Pulls are listed as they were opened, so their numbers rise.
      const left = presentIds.filter(
        (id) => after === null || !(Number(id) <= Number(after)),
      );
      const stopped = await refreshPresent({ ...request, refreshOpen }, left);
      if (stopped || next === null) return stopped;
      place.rest = { step: "open", cursor: next, after: null };
    }
    return await interrupted(request, "incomplete-read");
  }

  /** Record every page of the scope that is not recorded yet. Answers the page
   * count, or how the scan ended before the last page. */
  async function enumerate(
    request: RunningScan,
    reader: SourceReader,
    { scanBoundaryId, pages, complete, ...part }: Part,
  ): Promise<number | Stopped> {
    if (complete) return pages;
    const { partition, scope, signal, refreshOpen } = request;
    let { cursor } = part;
    for (let pageSeq = pages + 1; pageSeq <= MAX_PAGES; pageSeq += 1) {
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
        ...(isResumable(request) ? { next } : {}),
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

  /** Settle some missed rows, and keep the place after the last one. */
  async function settleEach(
    request: RunningScan,
    candidates: readonly InventoryCandidate[],
    settle: (candidate: InventoryCandidate) => Promise<Stopped | undefined>,
  ): Promise<Stopped | undefined> {
    for (const candidate of candidates) {
      if (request.signal?.aborted)
        return await interrupted(request, "cancelled");
      const stopped = await settle(candidate);
      if (stopped) return stopped;
      request.refreshOpen?.add(candidate.target);
      request.place.rest = { ...BEGINNING, after: candidate.item };
    }
    // The last rows are followed by the next step, which keeps its own place.
    return candidates.length < CANDIDATE_PAGE
      ? undefined
      : await request.checkpoint();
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
    let after = request.place.rest.after ?? undefined;
    for (;;) {
      const candidates = await storage.inventoryDeletionCandidates(
        request.partition,
        scanBoundaryId,
        CANDIDATE_PAGE,
        after,
      );
      const settle = async (candidate: InventoryCandidate) => {
        const gone = await confirm(request, reader, enumerated, candidate);
        if (typeof gone !== "boolean") return gone;
        (gone ? deleted : kept).push(candidate.item);
        return undefined;
      };
      const stopped = await settleEach(request, candidates, settle);
      if (stopped) return { ...stopped, deleted };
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

  const isResumable = ({ refreshOpen }: ScanRequest) =>
    refreshOpen === undefined;

  /** Keep where the next part goes on, or null when none does. */
  async function keepPlace(
    request: ScanRequest,
    scanBoundaryId: string,
    rest: InventoryRest | null,
    done = false,
  ): Promise<StorageRefusal | undefined> {
    if (!isResumable(request)) return undefined;
    const { partition } = request;
    const decision = await storage.recordInventoryRest({
      partition,
      scanBoundaryId,
      rest,
      done,
      nowMs: nowMs(),
    });
    return decision.ok ? undefined : decision.code;
  }

  /** Go on with the interrupted scan of this scope, or start a new one. A
   * boundary is never extended: one that has ended is followed by another. */
  async function begin(
    request: ScanRequest,
    grantRevision: number,
  ): Promise<Part | Stopped> {
    const { partition, scope } = request;
    const scanBoundaryId = randomBytes(16).toString("hex");
    const earlier = isResumable(request)
      ? await storage.unfinishedInventoryScan(partition, scope, nowMs())
      : undefined;
    if (earlier?.scan.grantRevision !== grantRevision) {
      const started = await storage.startInventoryScan({
        partition,
        scope,
        scanBoundaryId,
        grantRevision,
        resumable: isResumable(request),
        nowMs: nowMs(),
      });
      const none = { pages: 0, complete: false, cursor: null, rest: BEGINNING };
      return started.ok
        ? { scanBoundaryId, ...none }
        : await ended(request, started.code);
    }
    const { scan, rest, next: cursor } = earlier;
    const { pagesReceived: pages, complete } = scan;
    const part = { pages, complete, cursor, rest };
    // The open items are read like any other, under no boundary.
    if (rest.step === "open" || nowMs() < scan.expiresAtMs)
      return { scanBoundaryId: scan.scanBoundaryId, ...part };
    const renewed = await storage.renewInventoryScan({
      partition,
      scanBoundaryId: scan.scanBoundaryId,
      renewedBoundaryId: scanBoundaryId,
      nowMs: nowMs(),
    });
    return renewed.ok
      ? { scanBoundaryId, ...part }
      : await ended(request, renewed.code);
  }

  /** List what is left of the scope and ask about the rows it missed. */
  async function scanScope(
    request: RunningScan,
    reader: SourceReader,
    part: Part,
  ): Promise<ScanResult> {
    const { partition, signal } = request;
    const { scanBoundaryId } = part;
    const pages = await enumerate(request, reader, part);
    if (typeof pages !== "number") return pages;
    const scan = { partition, scanBoundaryId };
    const refused = await settleScan(storage, scan, nowMs, signal);
    if (refused !== undefined) return await ended(request, refused);
    return await removeConfirmed(request, reader, { scanBoundaryId, pages });
  }

  async function runPart(
    request: RunningScan,
    reader: SourceReader,
    part: Part,
  ): Promise<ScanResult> {
    const { scanBoundaryId, pages } = part;
    const result: ScanResult =
      part.rest.step === "scope"
        ? await scanScope(request, reader, part)
        : { kind: "completed", scanBoundaryId, pages, deleted: [], kept: [] };
    const stopped =
      result.kind === "completed" && request.readOpen
        ? await readOpenItems(request, reader)
        : undefined;
    return stopped ?? result;
  }

  return {
    /** Scan one scope, from where the last scan of it was interrupted. */
    async scan(asked: ScanRequest): Promise<ScanResult> {
      const served = await servedBy(asked);
      if (typeof served === "string") return await interrupted(asked, served);
      const part = await begin(asked, served.authorityGeneration);
      if ("kind" in part) return part;
      const place = { rest: part.rest };
      const checkpoint = async () => {
        const code = await keepPlace(asked, part.scanBoundaryId, place.rest);
        return code && (await ended(asked, code));
      };
      const readAhead = new Set<string>();
      const request = { ...asked, readAhead, place, checkpoint };
      const result = await runPart(request, served.reader, part);
      const isDone = result.kind === "completed";
      const isOver =
        isDone ||
        (result.kind === "interrupted" && STARTS_OVER.has(result.reason));
      const unkept = await keepPlace(
        request,
        part.scanBoundaryId,
        isOver ? null : place.rest,
        isDone,
      );
      await notifyWork(options, asked.partition);
      if (unkept === undefined) return result;
      const { partition, scope: target } = asked;
      options.onDefect?.({ stage: "read", partition, target, cause: unkept });
      return isDone ? await ended(request, unkept) : result;
    },

    /** Ask the source about every row a connector's complete scan missed. A
     * source this Hub cannot read answers nothing, so its rows stay marked. */
    async confirmMissing(scan: EnumeratedScan): Promise<void> {
      const served = await servedBy(scan);
      if (typeof served === "string") return;
      const place = { rest: BEGINNING };
      // This scan is a connector's, which keeps its own place.
      const checkpoint = async () => undefined;
      const readAhead = new Set<string>();
      const request = { ...scan, readAhead, place, checkpoint };
      await removeConfirmed(request, served.reader, scan);
      await notifyWork(options, scan.partition);
    },
  };
}
