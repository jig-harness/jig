import type { ViewerChangesRequest } from "@jig/protocol/contract";
import type { Made } from "./answer-age.ts";
import { ViewerError } from "./protocol.ts";
import {
  BatchAssembly,
  type BatchPart,
  type CommittedView,
} from "./viewer-state.ts";

export type ChangeRequest = ViewerChangesRequest["payload"];

/** Leave time for the Hub and the network within the changes request deadline. */
const HOLD_MS = 3_000;

export async function readViewerBatch(
  previous: CommittedView,
  wait: boolean,
  read: (payload: ChangeRequest) => Promise<{ part: BatchPart; made: Made }>,
): Promise<CommittedView> {
  const parts = new BatchAssembly(previous);
  let payload: ChangeRequest = {
    cursor: previous.cursor,
    waitMs: wait ? HOLD_MS : 0,
  };
  while (true) {
    const { part, made } = await read(payload);
    if (
      part.scopeInvalidation &&
      part.scopeInvalidation.reason !== "cursor-expired"
    )
      throw new ViewerError("grant-changed");
    if (part.reset || part.scopeInvalidation)
      throw new ViewerError("cursor-expired");
    const next = parts.add(part, made);
    if ("rows" in next) return next;
    payload = { cursor: previous.cursor, waitMs: 0, ...next };
  }
}
