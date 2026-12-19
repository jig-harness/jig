import { viewerError } from "@jig/protocol/bindings/cli";
import type {
  ErrorEnvelope,
  ViewerBatchReply,
  WatchRecord,
} from "@jig/protocol/contract";
import { cliRequest } from "./arguments.ts";
import type { HubCall, HubClient } from "./client.ts";

type Batch = ViewerBatchReply["payload"];
type BatchRecord = Extract<WatchRecord, { kind: "watch.batch" }>;
type ReadBatch = Extract<HubCall<"viewer.changes">, { ok: true }>;

const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const encoder = new TextEncoder();

export type CompleteBatch =
  | {
      kind: "complete";
      records: BatchRecord[];
      /** Whether this is a new revision. A record omits the inbox and health changes. */
      changed: boolean;
      cursor: string;
      expiresAt: number;
    }
  | { kind: "reset"; payload: Batch; expiresAt: number }
  | { kind: "error"; error: ErrorEnvelope };

function badBatch(): CompleteBatch {
  return {
    kind: "error",
    error: viewerError(
      "internal-defect",
      "The Hub returned an inconsistent watch batch.",
    ),
  };
}

export function readBatch(
  client: HubClient,
  cursor: string,
  part?: { id: string; index: number },
) {
  return client.call(
    "viewer.changes",
    cliRequest("viewer.changes", {
      cursor,
      ...(part === undefined
        ? { waitMs: 30_000 }
        : { waitMs: 0, batchId: part.id, partIndex: part.index }),
    }),
  );
}

function toRecord(value: ViewerBatchReply): BatchRecord {
  const {
    cursor,
    streamSeq,
    grantRevision,
    scopeDigest,
    serverTimeMs,
    updates,
    removals,
  } = value.payload;
  return {
    kind: "watch.batch",
    v: 1,
    id: value.id,
    payload: {
      cursor,
      streamSeq,
      grantRevision,
      scopeDigest,
      serverTimeMs,
      updates,
      removals,
    },
  };
}

function isReset(value: Batch): boolean {
  return value.reset === true || value.scopeInvalidation !== undefined;
}

function hasChanges(value: Batch): boolean {
  return (
    value.updates.length > 0 ||
    value.removals.length > 0 ||
    (value.inboxUpdates?.length ?? 0) > 0 ||
    (value.inboxRemovals?.length ?? 0) > 0 ||
    value.healthDelta !== undefined
  );
}

function isSingleBatch({ batchId, batchPart, batchTotal }: Batch): boolean {
  return (
    (batchId === undefined &&
      batchPart === undefined &&
      batchTotal === undefined) ||
    (batchId !== undefined && batchPart === 1 && batchTotal === 1)
  );
}

function matchesPart(
  part: Batch,
  start: Batch,
  index: number,
  total: number,
): boolean {
  return (
    part.batchId === start.batchId &&
    part.batchPart === index &&
    part.batchTotal === total &&
    part.streamSeq === start.streamSeq + index - 1 &&
    part.grantRevision === start.grantRevision &&
    part.scopeDigest === start.scopeDigest &&
    (part.cursor !== null) === (index === total)
  );
}

async function assembleSplit(
  client: HubClient,
  cursor: string,
  start: ReadBatch,
  id: string,
  total: number,
): Promise<CompleteBatch> {
  const first = toRecord(start.reply);
  const records = [first];
  let expiresAt = start.expiresAt;
  let bytes = encoder.encode(JSON.stringify(first)).length;
  for (let index = 2; index <= total; index++) {
    const result = await readBatch(client, cursor, { id, index });
    if (!result.ok) return { kind: "error", error: result.error };
    const part = result.reply.payload;
    if (isReset(part))
      return { kind: "reset", payload: part, expiresAt: result.expiresAt };
    if (!matchesPart(part, start.reply.payload, index, total))
      return badBatch();
    const record = toRecord(result.reply);
    bytes += encoder.encode(JSON.stringify(record)).length;
    if (bytes > MAX_BUFFER_BYTES) return badBatch();
    records.push(record);
    expiresAt = Math.min(expiresAt, result.expiresAt);
    if (part.cursor !== null)
      return {
        kind: "complete",
        records,
        changed: true,
        cursor: part.cursor,
        expiresAt,
      };
  }
  return badBatch();
}

/** Hold all parts until the last reply has passed the same authorization and batch checks. */
export async function completeBatch(
  client: HubClient,
  cursor: string,
  start: HubCall<"viewer.changes">,
): Promise<CompleteBatch> {
  if (!start.ok) return { kind: "error", error: start.error };
  const first = start.reply.payload;
  if (isReset(first))
    return { kind: "reset", payload: first, expiresAt: start.expiresAt };
  if (first.cursor !== null)
    return isSingleBatch(first)
      ? {
          kind: "complete",
          records: [toRecord(start.reply)],
          changed: hasChanges(first),
          cursor: first.cursor,
          expiresAt: start.expiresAt,
        }
      : badBatch();
  const { batchId, batchPart, batchTotal } = first;
  if (
    batchId === undefined ||
    batchPart !== 1 ||
    batchTotal === undefined ||
    batchTotal < 2
  )
    return badBatch();
  return assembleSplit(client, cursor, start, batchId, batchTotal);
}
