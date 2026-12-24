import type { Made } from "./answer-age.ts";
import type {
  ViewerBatchReply,
  ViewerHealthSummary,
  ViewerInboxItem,
  ViewerRowUpdate,
  ViewerSnapshotReply,
} from "@jig/protocol/contract";
import { isRepoIconDataUrl } from "@jig/protocol/repo-icon";
import { ViewerError } from "./protocol.ts";
import type { ReadPosition } from "./view-position.ts";

type SnapshotPage = ViewerSnapshotReply["payload"];
export type BatchPart = ViewerBatchReply["payload"] & {
  readPosition?: ReadPosition | undefined;
};

interface RowChanges {
  readonly from: string;
  readonly updated: ReadonlySet<string>;
  readonly removed: ReadonlySet<string>;
}

export interface CommittedView {
  readonly cursor: string;
  readonly activeWork?: boolean;
  readonly currentActiveWork?: true;
  readonly streamSeq: number;
  readonly readPosition?: ReadPosition | undefined;
  /** Hub clock timestamp (ms) from page 1 of a snapshot or part 1 of a batch. */
  readonly serverTimeMs?: number;
  /** The earliest the Hub can have made that page or part, by this device's
   * clock. Kept rows have none. */
  readonly madeAtMs?: number;
  readonly rows: ReadonlyMap<string, ViewerRowUpdate>;
  readonly rowChanges?: RowChanges;
  readonly inbox: ReadonlyMap<string, ViewerInboxItem>;
  readonly health: ViewerHealthSummary;
  /** Validated base64 `data:` icon URIs keyed by lowercased `owner/name`. */
  readonly repoIcons?: ReadonlyMap<string, string>;
  /** When the Hub last named each of `repoIcons` it no longer names, by this
   * device's clock; the others are the Hub's own. */
  readonly repoIconsAt?: ReadonlyMap<string, number>;
  /** Set when the Hub serves no feed yet and these rows are its plain list of
   * the newest work: how much work that list counts in all. */
  readonly listed?: number;
}

/** Changes can be applied only to the view they followed. */
export function rowChangesSince(
  before: CommittedView | undefined,
  after: CommittedView | undefined,
): RowChanges | undefined {
  const change = after?.rowChanges;
  return change?.from === before?.cursor ? change : undefined;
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
  #position: ReadPosition | undefined;
  #made: Made | undefined;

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
      ...this.#made,
      rows: new Map(this.#rows),
      inbox: new Map(this.#inbox),
      health: first.health,
      ...(repoIcons !== undefined ? { repoIcons } : {}),
    };
  }

  add(
    part: SnapshotPage,
    made?: Made,
    position?: ReadPosition,
  ): string | CommittedView {
    if (this.#first === undefined) {
      this.#made = made;
      this.#position = position;
    }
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
      ...this.#made,
      ...(this.#position ? { readPosition: this.#position } : {}),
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
  #made: Made | undefined;

  constructor(base: CommittedView) {
    this.#base = base;
  }

  add(
    part: BatchPart,
    made?: Made,
  ): { batchId: string; partIndex: number } | CommittedView {
    if (!this.#valid(part)) throw new ViewerError("feed-sequence");
    if (this.#parts.length === 0) this.#made = made;
    this.#parts.push(part);
    if (part.cursor === null && part.batchId !== undefined) {
      return { batchId: part.batchId, partIndex: this.#parts.length + 1 };
    }
    if (part.cursor === null) throw new ViewerError("feed-sequence");
    return this.#commit(part.cursor, part.streamSeq, part.readPosition);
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

  #commit(
    cursor: string,
    streamSeq: number,
    position: ReadPosition | undefined,
  ): CommittedView {
    let inbox: Map<string, ViewerInboxItem> | undefined;
    let health = this.#base.health;
    let repoIcons = this.#base.repoIcons;
    for (const part of this.#parts) {
      if (changesInbox(part)) {
        inbox ??= new Map(this.#base.inbox);
        applyInbox(inbox, part);
      }
      health = part.healthDelta ?? health;
      if (part.repoIcons !== undefined)
        repoIcons = parseRepoIcons(part.repoIcons);
    }
    return {
      cursor,
      streamSeq,
      ...(position ? { readPosition: position } : {}),
      ...(this.#base.activeWork ? { activeWork: true } : {}),
      ...this.#made,
      ...mergeRows(this.#base, this.#parts),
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

function mergeRows(
  base: CommittedView,
  parts: readonly BatchPart[],
): Pick<CommittedView, "rows" | "rowChanges"> {
  const changes = parts.filter(
    ({ updates, removals }) => updates.length || removals.length,
  );
  if (!changes.length) return { rows: base.rows };
  const rows = new Map(base.rows);
  const updated = new Set<string>();
  const removed = new Set<string>();
  for (const part of changes) {
    for (const id of part.removals) {
      rows.delete(id);
      updated.delete(id);
      removed.add(id);
    }
    for (const row of part.updates) {
      const prior = rows.get(row.workId);
      if (prior && row.evidenceRevision < prior.evidenceRevision) continue;
      rows.set(row.workId, row);
      removed.delete(row.workId);
      updated.add(row.workId);
    }
  }
  return { rows, rowChanges: { from: base.cursor, updated, removed } };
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
