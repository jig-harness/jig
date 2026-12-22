import type {
  ViewerBatchReply,
  ViewerHealthSummary,
  ViewerInboxItem,
  ViewerRowUpdate,
  ViewerSnapshotReply,
} from "@jig/protocol/contract";
import { isRepoIconDataUrl } from "@jig/protocol/repo-icon";
import { ViewerError } from "./protocol.ts";

type SnapshotPage = ViewerSnapshotReply["payload"];
export type BatchPart = ViewerBatchReply["payload"];

export interface CommittedView {
  readonly cursor: string;
  readonly streamSeq: number;
  /** Hub clock timestamp (ms) from page 1 of a snapshot or part 1 of a batch. */
  readonly serverTimeMs?: number;
  readonly rows: ReadonlyMap<string, ViewerRowUpdate>;
  readonly inbox: ReadonlyMap<string, ViewerInboxItem>;
  readonly health: ViewerHealthSummary;
  /** Validated base64 `data:` icon URIs keyed by lowercased `owner/name`. */
  readonly repoIcons?: ReadonlyMap<string, string>;
  /** Set when the Hub serves no feed yet and these rows are its plain list of
   * the newest work: how much work that list counts in all. */
  readonly listed?: number;
}

function parseRepoIcons(
  raw: Readonly<Record<string, string>> | undefined,
): ReadonlyMap<string, string> | undefined {
  if (raw === undefined) return undefined;
  const icons = new Map<string, string>();
  for (const [repoId, uri] of Object.entries(raw)) {
    if (isRepoIconDataUrl(uri)) icons.set(repoId.toLowerCase(), uri);
  }
  return icons;
}

export class SnapshotAssembly {
  readonly #rows = new Map<string, ViewerRowUpdate>();
  readonly #inbox = new Map<string, ViewerInboxItem>();
  readonly #seen = new Set<string>();
  #first: SnapshotPage | undefined;
  #serverTimeMs: number | undefined;

  /** Rows read so far. */
  get received(): number {
    return this.#rows.size;
  }

  /** The rows read so far, to be read while the rest comes. Nobody confirms
   * them, and the view is no position to go on from. */
  sofar(): CommittedView | undefined {
    const first = this.#first;
    if (!first) return undefined;
    const repoIcons = parseRepoIcons(first.repoIcons);
    return {
      cursor: first.cursor,
      streamSeq: first.streamSeq,
      ...(this.#serverTimeMs !== undefined
        ? { serverTimeMs: this.#serverTimeMs }
        : {}),
      rows: new Map(this.#rows),
      inbox: new Map(this.#inbox),
      health: first.health,
      ...(repoIcons !== undefined ? { repoIcons } : {}),
    };
  }

  add(part: SnapshotPage, serverTimeMs?: number): string | CommittedView {
    if (this.#first === undefined) this.#serverTimeMs = serverTimeMs;
    const first = this.#first ?? part;
    this.#first = first;
    const { hasMore, nextCursor, watermarkRevision } = part.page;
    if (
      watermarkRevision !== first.page.watermarkRevision ||
      part.streamSeq < first.streamSeq ||
      part.scopeDigest !== first.scopeDigest ||
      part.grantRevision !== first.grantRevision ||
      hasMore !== (nextCursor !== null) ||
      (nextCursor !== null && this.#seen.has(nextCursor))
    ) {
      throw new ViewerError("snapshot-sequence");
    }
    for (const row of part.rows) {
      if (this.#rows.has(row.workId))
        throw new ViewerError("snapshot-sequence");
      this.#rows.set(row.workId, row);
    }
    for (const item of part.inbox) this.#inbox.set(item.inboxId, item);
    if (nextCursor !== null) {
      this.#seen.add(nextCursor);
      return nextCursor;
    }
    const repoIcons = parseRepoIcons(first.repoIcons);
    return {
      cursor: first.cursor,
      streamSeq: first.streamSeq,
      ...(this.#serverTimeMs !== undefined
        ? { serverTimeMs: this.#serverTimeMs }
        : {}),
      rows: this.#rows,
      inbox: this.#inbox,
      health: first.health,
      ...(repoIcons !== undefined ? { repoIcons } : {}),
    };
  }
}

export class BatchAssembly {
  readonly #base: CommittedView;
  readonly #parts: BatchPart[] = [];
  #serverTimeMs: number | undefined;

  constructor(base: CommittedView) {
    this.#base = base;
  }

  add(
    part: BatchPart,
    serverTimeMs?: number,
  ): { batchId: string; partIndex: number } | CommittedView {
    if (!this.#valid(part)) throw new ViewerError("feed-sequence");
    if (this.#parts.length === 0) this.#serverTimeMs = serverTimeMs;
    this.#parts.push(part);
    if (part.cursor === null && part.batchId !== undefined) {
      return { batchId: part.batchId, partIndex: this.#parts.length + 1 };
    }
    if (part.cursor === null) throw new ViewerError("feed-sequence");
    return this.#commit(part.cursor, part.streamSeq);
  }

  #valid(part: BatchPart): boolean {
    if (part.streamSeq < this.#base.streamSeq) return false;
    if (
      part.streamSeq > this.#base.streamSeq &&
      part.cursor === this.#base.cursor
    )
      return false;
    if (part.streamSeq === this.#base.streamSeq && hasChanges(part))
      return false;
    return this.#validPart(part);
  }

  #validPart(part: BatchPart): boolean {
    const { batchId, batchPart, batchTotal, cursor } = part;
    if (
      batchId === undefined &&
      batchPart === undefined &&
      batchTotal === undefined
    ) {
      return this.#parts.length === 0 && cursor !== null;
    }
    if (
      batchId === undefined ||
      batchPart === undefined ||
      batchTotal === undefined ||
      batchTotal < 2 ||
      batchPart > batchTotal ||
      batchPart !== this.#parts.length + 1 ||
      (cursor === null) !== batchPart < batchTotal ||
      part.streamSeq <= this.#base.streamSeq
    )
      return false;
    return this.#sameBatch(part, batchPart);
  }

  #sameBatch(part: BatchPart, batchPart: number): boolean {
    const { batchId, batchTotal } = part;
    const first = this.#parts[0];
    if (!first) return true;
    if (
      batchId !== first.batchId ||
      batchTotal !== first.batchTotal ||
      part.scopeDigest !== first.scopeDigest ||
      part.grantRevision !== first.grantRevision
    )
      return false;
    // Parts are numbered consecutively from part 1's sequence.
    return part.streamSeq === first.streamSeq + batchPart - 1;
  }

  #commit(cursor: string, streamSeq: number): CommittedView {
    let rows: Map<string, ViewerRowUpdate> | undefined;
    let inbox: Map<string, ViewerInboxItem> | undefined;
    let health = this.#base.health;
    let repoIcons = this.#base.repoIcons;
    for (const part of this.#parts) {
      if (part.updates.length || part.removals.length) {
        rows ??= new Map(this.#base.rows);
        applyRows(rows, part);
      }
      if (changesInbox(part)) {
        inbox ??= new Map(this.#base.inbox);
        applyInbox(inbox, part);
      }
      health = part.healthDelta ?? health;
      if (part.repoIcons !== undefined)
        repoIcons = parseRepoIcons(part.repoIcons);
    }
    const serverTimeMs = this.#serverTimeMs ?? this.#base.serverTimeMs;
    return {
      cursor,
      streamSeq,
      ...(serverTimeMs !== undefined ? { serverTimeMs } : {}),
      rows: rows ?? this.#base.rows,
      inbox: inbox ?? this.#base.inbox,
      health,
      ...(repoIcons !== undefined ? { repoIcons } : {}),
    };
  }
}

function changesInbox(part: BatchPart): boolean {
  return Boolean(
    part.inboxReplaced ||
      part.inboxUpdates?.length ||
      part.inboxRemovals?.length,
  );
}

function hasChanges(part: BatchPart): boolean {
  return Boolean(
    part.updates.length ||
      part.removals.length ||
      changesInbox(part) ||
      part.healthDelta ||
      part.repoIcons !== undefined,
  );
}

function applyRows(rows: Map<string, ViewerRowUpdate>, part: BatchPart): void {
  for (const id of part.removals) rows.delete(id);
  for (const row of part.updates) {
    const prior = rows.get(row.workId);
    if (!prior || row.evidenceRevision >= prior.evidenceRevision)
      rows.set(row.workId, row);
  }
}

function applyInbox(
  inbox: Map<string, ViewerInboxItem>,
  part: BatchPart,
): void {
  // The Hub no longer knew the Inbox that this view has: nothing of it stays.
  if (part.inboxReplaced) inbox.clear();
  for (const id of part.inboxRemovals ?? []) inbox.delete(id);
  for (const item of part.inboxUpdates ?? []) inbox.set(item.inboxId, item);
}
