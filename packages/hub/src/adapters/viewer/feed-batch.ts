import type {
  ViewerChangesRequest,
  ViewerHealthSummary,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import {
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerResult,
} from "../../core/viewer/ports.ts";
import { jsonBytes, MAX_FEED_REPLY_BYTES } from "./icon-budget.ts";
import type { Batch } from "./recovered-feed.ts";

export type Delta =
  | { readonly row: ViewerRowUpdate }
  | { readonly gone: string };
/** Updates and removals in one part of a batch, as the contract allows. */
const MAX_DELTAS = 200;

const updatesOf = (part: readonly Delta[]) =>
  part.flatMap((delta) => ("row" in delta ? [delta.row] : []));
const removalsOf = (part: readonly Delta[]) =>
  part.flatMap((delta) => ("gone" in delta ? [delta.gone] : []));

function splitLayout(
  firstPart: readonly Delta[],
  rowParts: number,
  healthDelta: ViewerHealthSummary | undefined,
  repoIconsDelta: Readonly<Record<string, string>> | undefined,
  inboxFields: {
    readonly inboxUpdates?: ViewerInboxItem[];
    readonly inboxRemovals?: string[];
    readonly inboxReplaced?: true;
  },
  hasInbox: boolean,
) {
  const firstRowsBytes = jsonBytes({
    updates: updatesOf(firstPart),
    removals: removalsOf(firstPart),
    ...(healthDelta ? { healthDelta } : {}),
  });
  const inboxBytes = jsonBytes(inboxFields);
  const separateInbox =
    hasInbox &&
    firstPart.length > 0 &&
    firstRowsBytes + inboxBytes + 64 > MAX_FEED_REPLY_BYTES;
  const firstTotalBytes = firstRowsBytes + (separateInbox ? 0 : inboxBytes);
  const separateIcons =
    repoIconsDelta !== undefined &&
    (firstPart.length > 0 || (hasInbox && !separateInbox)) &&
    firstTotalBytes + jsonBytes(repoIconsDelta) + 64 > MAX_FEED_REPLY_BYTES;
  return {
    inboxPartIndex: separateInbox ? rowParts : 0,
    total: rowParts + (separateInbox ? 1 : 0) + (separateIcons ? 1 : 0),
    separateIcons,
  };
}

export function splitBatch(
  deltas: readonly Delta[],
  streamSeq: number,
  cursorAt: (streamSeq: number) => string,
  healthDelta: ViewerHealthSummary | undefined,
  repoIconsDelta: Readonly<Record<string, string>> | undefined,
  inboxUpdates: readonly ViewerInboxItem[],
  inboxRemovals: readonly string[],
  inboxReplaced: boolean,
): readonly Batch[] {
  const rowParts = Math.max(1, Math.ceil(deltas.length / MAX_DELTAS));
  const slices = Array.from({ length: rowParts }, (_, index) =>
    deltas.slice(index * MAX_DELTAS, (index + 1) * MAX_DELTAS),
  );
  const hasInbox =
    inboxReplaced || inboxUpdates.length > 0 || inboxRemovals.length > 0;
  const inboxFields = {
    ...(inboxReplaced ? { inboxReplaced } : {}),
    ...(inboxUpdates.length ? { inboxUpdates: [...inboxUpdates] } : {}),
    ...(inboxRemovals.length ? { inboxRemovals: [...inboxRemovals] } : {}),
  };
  const { inboxPartIndex, total, separateIcons } = splitLayout(
    slices[0] ?? [],
    rowParts,
    healthDelta,
    repoIconsDelta,
    inboxFields,
    hasInbox,
  );
  const batchId = crypto.randomUUID().replaceAll("-", "");
  const iconsIndex = separateIcons ? total - 1 : 0;
  return Array.from({ length: total }, (_, index) => {
    const part = slices[index] ?? [];
    const seq = streamSeq + index;
    const meta =
      total > 1 ? { batchId, batchPart: index + 1, batchTotal: total } : {};
    return {
      cursor: index === total - 1 ? cursorAt(seq) : null,
      ...meta,
      streamSeq: seq,
      ...(index === 0 && healthDelta ? { healthDelta } : {}),
      ...(hasInbox && index === inboxPartIndex ? inboxFields : {}),
      ...(repoIconsDelta !== undefined && index === iconsIndex
        ? { repoIcons: repoIconsDelta }
        : {}),
      updates: updatesOf(part),
      removals: removalsOf(part),
    };
  });
}

interface HeldBatch {
  readonly cursor: string;
  readonly principalId: string;
  readonly parts: readonly Batch[];
  /** The decision its rows were read at. */
  readonly serial: number;
  readonly untilMs: number;
}

const BATCH_LIFETIME_MS = 60_000;
const BATCHES_PER_VIEWER = 4;

export function heldFeedBatches(
  now: () => number,
  left: (serial: number, access: ViewerAccess) => boolean,
) {
  const held = new Map<string, HeldBatch>();
  /** Keep the parts of a batch, so that all of them are of one moment. */
  function hold(batch: HeldBatch, nowMs: number) {
    for (const [id, { untilMs }] of held) if (untilMs <= nowMs) held.delete(id);
    const own = [...held].filter(
      ([, { principalId }]) => principalId === batch.principalId,
    );
    for (const [id] of own.slice(
      0,
      Math.max(0, 1 + own.length - BATCHES_PER_VIEWER),
    ))
      held.delete(id);
    held.set(batch.parts[0]?.batchId ?? "", batch);
  }

  function heldPart(
    { cursor, batchId = "", partIndex = 0 }: ViewerChangesRequest["payload"],
    access: ViewerAccess,
  ): ViewerResult<Batch> {
    const batch = held.get(batchId);
    const part = batch?.parts[partIndex - 1];
    return part &&
      batch.cursor === cursor &&
      batch.principalId === access.principalId &&
      batch.untilMs > now() &&
      !left(batch.serial, access)
      ? succeed(part)
      : // The client starts over from the cursor it saved.
        refuse("hub-busy", "The Hub does not hold this batch any more.");
  }

  return { hold, part: heldPart, lifetimeMs: BATCH_LIFETIME_MS };
}
