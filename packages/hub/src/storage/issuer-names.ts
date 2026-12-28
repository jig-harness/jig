// Scope: which issuer each stored person of the company's provider was named
// under. A name is a digest of the issuer and the subject, so it does not say.
// The record of what the Hub ran with does: the issuer of the last start before
// the name was written.
import { sql } from "drizzle-orm/sql";
import {
  type Queries,
  readQuery,
  safeInteger,
  storedInteger,
} from "./connection.ts";
import { storedBody } from "./enrollment-records.ts";
import { exportOperations } from "./exports.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  hasTerms,
  MAPPING,
  readViewerGrants,
  type StoredMapping,
  viewerOperations,
} from "./viewers.ts";

interface IssuerName {
  readonly principalId: string;
  readonly issuer: string;
}

/** The people whose access or revocation was decided by name, each with the
 * issuer that made the name. What a group gives follows the person to another
 * issuer, and these two do not. */
function issuerNames(db: Queries, nowMs: number): readonly IssuerName[] {
  const now = safeInteger(nowMs, "Hub clock");
  const starts = db
    .all<{ occurred_ms: bigint; body: string }>(
      sql`SELECT occurred_ms,body FROM event_record WHERE p='directory'
        AND family='group-grants' AND entity=${MAPPING} ORDER BY revision DESC`,
    )
    .flatMap(({ occurred_ms, body }) => {
      const { source } = storedBody<StoredMapping>(body, "group-grants");
      return source
        ? [
            {
              issuer: source.issuer,
              atMs: storedInteger(occurred_ms, "event_record.occurred_ms"),
            },
          ]
        : [];
    });
  const issuerAt = (occurredMs: bigint) => {
    const atMs = storedInteger(occurredMs, "event_record.occurred_ms");
    return starts.find((one) => one.atMs <= atMs)?.issuer;
  };
  const times = new Map(
    db
      .all<{ entity: string; first: bigint; last: bigint }>(
        sql`SELECT entity,min(occurred_ms) AS first,max(occurred_ms) AS last FROM event_record
          WHERE p='directory' AND family='viewer' AND entity LIKE 'oidc:%' GROUP BY entity`,
      )
      .map(({ entity, first, last }) => [entity, { first, last }]),
  );
  return readViewerGrants(db).flatMap((viewer) => {
    const { principalId, status, expiresAtMs } = viewer;
    const written = times.get(principalId);
    if (!written) return [];
    const isRevoked = status === "revoked";
    if (!isRevoked && !(hasTerms(viewer) && expiresAtMs > now)) return [];
    const issuer = issuerAt(written.first);
    // Revoking an old name after a change of issuer is how it is cleared.
    const isCleared = isRevoked && issuerAt(written.last) !== issuer;
    return issuer && !isCleared ? [{ principalId, issuer }] : [];
  });
}

/** What the directory does with viewers and their exports, and who made their
 * names. */
export const namedViewerOperations = (
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) =>
  Object.assign(
    viewerOperations(mutate, read, now),
    exportOperations(mutate, read, now),
    { issuerNames: () => readQuery(() => issuerNames(read, now())) },
  );
