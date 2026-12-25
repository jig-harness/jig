import type {
  ViewerChangesRequest,
  ViewerHealthSummary,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { viewerReplyLimit } from "@jig/protocol/bindings/cli";
import {
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerFailure,
  type ViewerResult,
} from "../../core/viewer/ports.ts";
import { jsonBytes, MAX_FEED_REPLY_BYTES } from "./icon-budget.ts";
import type { Batch } from "./recovered-feed.ts";

export type Delta =
  | { readonly row: ViewerRowUpdate }
  | { readonly gone: string };
/** Updates and removals in one part of a batch, as the contract allows. */
const MAX_DELTAS = 200;
/** What one record may take in a part of its own. The rest of the reply that a
 * client accepts is for what is only known when the part is sent: the cursor
 * (4 KiB at most), the grant and the row's review rounds (under 2 KiB). */
export const MAX_RECORD_BYTES = viewerReplyLimit("viewer.changes") - 16_384;

/** Cut the changes by count and by size, in their order. The first part keeps
 * room for the `reserved` bytes it also carries. A record too large to share a
 * part goes alone. Undefined when one is too large even for that. */
function cutDeltas(
  deltas: readonly Delta[],
  reserved: number,
): readonly (readonly Delta[])[] | undefined {
  let part: Delta[] = [];
  const parts = [part];
  let used = reserved;
  for (const delta of deltas) {
    // The comma that separates it from the next one counts too.
    const bytes = jsonBytes("row" in delta ? delta.row : delta.gone) + 1;
    if (bytes > MAX_RECORD_BYTES) return undefined;
    if (
      part.length === MAX_DELTAS ||
      (used > 0 && used + bytes > MAX_FEED_REPLY_BYTES)
    ) {
      part = [];
      parts.push(part);
      used = 0;
    }
    part.push(delta);
    used += bytes;
  }
  return parts;
}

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
): readonly [Batch, ...Batch[]] | ViewerFailure {
  const slices = cutDeltas(deltas, healthDelta ? jsonBytes(healthDelta) : 0);
  const hasInbox =
    inboxReplaced || inboxUpdates.length > 0 || inboxRemovals.length > 0;
  const inboxFields = {
    ...(inboxReplaced ? { inboxReplaced } : {}),
    ...(inboxUpdates.length ? { inboxUpdates: [...inboxUpdates] } : {}),
    ...(inboxRemovals.length ? { inboxRemovals: [...inboxRemovals] } : {}),
  };
  if (!slices || jsonBytes({ ...inboxFields, healthDelta }) > MAX_RECORD_BYTES)
    return refuse(
      "payload-too-large",
      "One record of this update is larger than a reply can carry.",
    );
  const { inboxPartIndex, total, separateIcons } = splitLayout(
    slices[0] ?? [],
    slices.length,
    healthDelta,
    repoIconsDelta,
    inboxFields,
    hasInbox,
  );
  const batchId = crypto.randomUUID().replaceAll("-", "");
  const iconsIndex = separateIcons ? total - 1 : 0;
  const partAt = (index: number): Batch => {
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
  };
  const later = Array.from({ length: total - 1 }, (_, index) =>
    partAt(index + 1),
  );
  return [partAt(0), ...later];
}

export const resultOf = (batch: Batch | ViewerFailure): ViewerResult<Batch> =>
  "ok" in batch ? batch : succeed(batch);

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

  /** The first part to send, with all of them held when there are more. */
  function first(
    parts: ReturnType<typeof splitBatch>,
    batch: Omit<HeldBatch, "parts">,
  ): Batch | ViewerFailure {
    if ("ok" in parts) return parts;
    if (parts.length > 1) hold({ ...batch, parts }, now());
    return parts[0];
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
        refuse("hub-busy", "This update is no longer available.");
  }

  return { first, part: heldPart, lifetimeMs: BATCH_LIFETIME_MS };
}
