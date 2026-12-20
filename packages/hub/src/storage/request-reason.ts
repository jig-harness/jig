import { digestBytes, failure, success } from "../recovery-log/integrity.ts";
import type {
  HostedRecoveryLog,
  RecoveryEvidence,
  RecoveryFence,
  RecoveryResult,
} from "../recovery-log/port.ts";
import {
  type Decision,
  HubStorageError,
  identifier,
  isIdentifier,
  type Queries,
  readQuery,
  refuse,
  unchanged,
} from "./connection.ts";
import { readVerifiedEvidence } from "./evidence.ts";
import type { RecoveryPurge } from "./recovered.ts";

/** A request's reason never changes, so it has one revision. */
const revision = 1;

const reasonObject = (requestId: string) =>
  `request-reason:${identifier(requestId)}`;

/** The text goes to the independent store. The log entry keeps its digest. */
export function reasonEvidence(
  requestId: string,
  reason: string,
): RecoveryEvidence {
  if (!reason.isWellFormed())
    throw new HubStorageError("invalid-input", "invalid request reason");
  const bytes = new TextEncoder().encode(reason);
  return {
    objectId: reasonObject(requestId),
    revision,
    digest: digestBytes(bytes),
    bytes,
  };
}

export type RequestReason =
  | { readonly state: "recorded"; readonly text: string }
  | { readonly state: "removed" };

function decodeReason(bytes: Uint8Array): RecoveryResult<RequestReason> {
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    return success({ state: "recorded", text });
  } catch {
    return failure("payload-digest-mismatch");
  }
}

export function requestReasonOperations(
  db: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  purge: RecoveryPurge,
  serving: () => boolean,
  stored: (
    db: Queries,
    requestId: string,
  ) => { readonly reasonDigest: string | null } | undefined,
) {
  return {
    /**
     * A request's reason, or undefined when there is no such request or it had
     * none. The caller decides who may read it.
     */
    async readRequestReason(
      requestId: string,
    ): Promise<RecoveryResult<RequestReason | undefined>> {
      if (!serving()) return failure("unavailable");
      if (!isIdentifier(requestId)) return success(undefined);
      const digest = readQuery(() => stored(db, requestId))?.reasonDigest;
      if (!digest) return success(undefined);
      const objectId = reasonObject(requestId);
      const read = await readVerifiedEvidence(db, log, fence, serving, {
        objectId,
        revision,
        digest,
      });
      if (!read.ok) return read;
      if (read.value) return decodeReason(read.value);
      // A purge reaches the independent store before this database.
      const markers = await log.readPurgeMarkers(fence);
      if (!markers.ok) return markers;
      return markers.value.some(
        (marker) =>
          marker.objectId === objectId && marker.throughRevision >= revision,
      )
        ? success({ state: "removed" })
        : failure("payload-missing");
    },

    /**
     * Remove a request's reason for good. Its log entry, its digest and its
     * effect stay. The caller decides who may remove it.
     */
    async purgeRequestReason(requestId: string): Promise<Decision> {
      if (!isIdentifier(requestId)) return refuse("not-found");
      return purge(
        { objectId: reasonObject(requestId), throughRevision: revision },
        (tx) => {
          const request = stored(tx, requestId);
          if (!request) return refuse("not-found");
          return request.reasonDigest === null ? unchanged : undefined;
        },
      );
    },
  };
}
