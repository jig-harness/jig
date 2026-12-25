import { sql } from "drizzle-orm/sql";
import { digestBytes, failure, success } from "../recovery-log/integrity.ts";
import type {
  HostedRecoveryLog,
  RecoveryEvidence,
  RecoveryFence,
  RecoveryResult,
} from "../recovery-log/port.ts";
import {
  changed,
  type Decision,
  first,
  HubStorageError,
  identifier,
  isIdentifier,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  unchanged,
} from "./connection.ts";
import { readVerifiedEvidence } from "./evidence.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type { RecoveryMutation, RecoveryPurge } from "./recovered.ts";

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

export interface RequestReasonRemovalAudit {
  readonly actor: string;
  readonly requestId: string;
  readonly removedAtMs: number;
}

function readRemovalAudit(
  tx: Queries,
  requestId: string,
): RequestReasonRemovalAudit | undefined {
  const row = first<{ body: string }>(
    tx,
    sql`SELECT body FROM event_record WHERE p='directory' AND family='audit'
      AND entity=${reasonObject(requestId)} AND binding='request-reason'
      ORDER BY revision DESC LIMIT 1`,
  );
  if (!row) return undefined;
  const body = parseStoredJson(row.body);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HubStorageError(
      "invalid-database",
      "invalid stored Hub audit event",
    );
  const record = body as Record<string, unknown>;
  if (
    record.version !== 1 ||
    !isIdentifier(record.actor) ||
    record.action !== "request-reason.remove" ||
    record.target !== requestId ||
    record.decision !== "removing" ||
    typeof record.recordedAtMs !== "number" ||
    !Number.isSafeInteger(record.recordedAtMs) ||
    record.recordedAtMs < 0
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid stored Hub audit event",
    );
  return {
    actor: record.actor,
    requestId,
    removedAtMs: record.recordedAtMs,
  };
}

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
  mutate: RecoveryMutation,
  db: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  purge: RecoveryPurge,
  serving: () => boolean,
  now: () => number,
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

    /** Who removed a request's reason and when, if an audit record was saved. */
    readRequestReasonRemoval(
      requestId: string,
    ): RequestReasonRemovalAudit | undefined {
      if (!isIdentifier(requestId)) return undefined;
      return readQuery(() => readRemovalAudit(db, requestId));
    },

    /**
     * Durably reserve the original remover and time before erasing evidence.
     * A later retry finds this record, so a crash between the independent
     * purge and its local marker cannot replace the original attribution.
     */
    prepareRequestReasonRemoval(requestId: string, actor: string) {
      const target = identifier(requestId);
      const who = identifier(actor);
      return mutate("directory", [], (tx) => {
        const existing = readRemovalAudit(tx, target);
        if (existing) return { ...unchanged, audit: existing };
        const removedAtMs = safeInteger(now(), "Hub clock");
        const body = canonicalJson({
          version: 1,
          actor: who,
          action: "request-reason.remove",
          target,
          decision: "removing",
          recordedAtMs: removedAtMs,
          revision: 1,
        });
        tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
          VALUES ('directory','audit',${reasonObject(target)},1,'request-reason',${removedAtMs},${body})`);
        return {
          ...changed,
          audit: { actor: who, requestId: target, removedAtMs },
        };
      });
    },
  };
}
