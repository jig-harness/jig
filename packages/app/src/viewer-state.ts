import type {
  ViewerBatchReply,
  ViewerHealthSummary,
  ViewerInboxItem,
  ViewerRowUpdate,
  ViewerSnapshotReply,
} from "@jig/protocol/contract";
import { ViewerError } from "./protocol.ts";

type SnapshotPage = ViewerSnapshotReply["payload"];
export type BatchPart = ViewerBatchReply["payload"];

export interface CommittedView {
  readonly cursor: string;
  readonly streamSeq: number;
  readonly rows: ReadonlyMap<string, ViewerRowUpdate>;
  readonly inbox: ReadonlyMap<string, ViewerInboxItem>;
  readonly health: ViewerHealthSummary;
}

export class SnapshotAssembly {
  readonly #rows = new Map<string, ViewerRowUpdate>();
  readonly #inbox = new Map<string, ViewerInboxItem>();
  readonly #seen = new Set<string>();
  #first: SnapshotPage | undefined;

  add(part: SnapshotPage): string | CommittedView {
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
    return {
      cursor: first.cursor,
      streamSeq: first.streamSeq,
      rows: this.#rows,
      inbox: this.#inbox,
      health: first.health,
    };
  }
}

export class BatchAssembly {
  readonly #base: CommittedView;
  readonly #parts: BatchPart[] = [];

  constructor(base: CommittedView) {
    this.#base = base;
  }

  add(part: BatchPart): { batchId: string; partIndex: number } | CommittedView {
    if (!this.#valid(part)) throw new ViewerError("feed-sequence");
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
    // The catalog's split trace numbers parts consecutively. A feed may also
    // use one sequence for the entire revision. Mixing the two is a gap.
    const numbered = first.streamSeq + batchPart - 1;
    const next = this.#parts[1]?.streamSeq;
    return (
      ((next === undefined || next === first.streamSeq) &&
        part.streamSeq === first.streamSeq) ||
      ((next === undefined || next === first.streamSeq + 1) &&
        part.streamSeq === numbered)
    );
  }

  #commit(cursor: string, streamSeq: number): CommittedView {
    let rows: Map<string, ViewerRowUpdate> | undefined;
    let inbox: Map<string, ViewerInboxItem> | undefined;
    let health = this.#base.health;
    for (const part of this.#parts) {
      if (part.updates.length || part.removals.length) {
        rows ??= new Map(this.#base.rows);
        applyRows(rows, part);
      }
      if (part.inboxUpdates?.length || part.inboxRemovals?.length) {
        inbox ??= new Map(this.#base.inbox);
        applyInbox(inbox, part);
      }
      health = part.healthDelta ?? health;
    }
    return {
      cursor,
      streamSeq,
      rows: rows ?? this.#base.rows,
      inbox: inbox ?? this.#base.inbox,
      health,
    };
  }
}

function hasChanges(part: BatchPart): boolean {
  return Boolean(
    part.updates.length ||
      part.removals.length ||
      part.inboxUpdates?.length ||
      part.inboxRemovals?.length ||
      part.healthDelta,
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
  for (const id of part.inboxRemovals ?? []) inbox.delete(id);
  for (const item of part.inboxUpdates ?? []) inbox.set(item.inboxId, item);
}
