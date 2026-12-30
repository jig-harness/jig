// Scope: how joins, enrollments and host credentials are stored in the
// directory partition: the `join`, `enrollment` and `revocation` event
// families, the credential rows and the host grant written with them.
import type { HostScope, JoinStartRequest } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { digestBytes } from "../recovery-log/integrity.ts";
import {
  first,
  HubStorageError,
  type Queries,
  storedInteger,
} from "./connection.ts";
import { directoryGrant } from "./directory.ts";
import { canonicalJson, hostPartition, parseStoredJson } from "./records.ts";

type JoinTerms = Omit<JoinStartRequest["payload"], "hostMode">;

export interface JoinApproval {
  readonly hostId: string;
  readonly generation: number;
  readonly ownerEligible: boolean;
  readonly scope: HostScope;
  readonly label?: string;
  readonly redeemChallenge: string;
  readonly actor: string;
}

/** One join attempt, as its latest `join` event holds it. */
export interface StoredJoin extends JoinTerms {
  readonly version: 1;
  readonly joinId: string;
  readonly recoveryEpoch: number;
  readonly pollTokenHash: string;
  readonly userCode: string;
  readonly attempts: number;
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
  readonly status: "pending" | "approved" | "denied" | "redeemed";
  readonly approval: JoinApproval | null;
}

/** One host's enrollment, as its latest `enrollment` event holds it. Its
 * revision is the host's grant revision, so each change to either moves both. */
export interface StoredEnrollment {
  readonly version: 1;
  readonly hostId: string;
  readonly generation: number;
  readonly credentialId: string;
  readonly credentialHash: string;
  readonly keyFingerprint: string;
  readonly boot: string;
  readonly role: "dispatcher" | "integration";
  readonly hostKind: "personal" | "shared";
  readonly ownerEligible: boolean;
  readonly totalSlots: number;
  readonly label: string;
  readonly scope: HostScope;
  readonly grantRevision: number;
  readonly grantExpiresAtMs: number;
  readonly status: "active" | "revoked";
}

export interface StoredCredential {
  readonly credentialId: string;
  readonly hostId: string;
  readonly generation: number;
  readonly publicKey: string;
  readonly keyFingerprint: string;
  readonly secretHash: string;
  readonly staged: boolean;
  readonly predecessor: string | null;
  readonly expiresAtMs: number;
  readonly revokedAtMs: number | null;
}

export type RevocationReason =
  | "operator-leave"
  | "decommission"
  | "key-rotation-cleanup"
  | "administrator";

export interface StoredRevocation {
  readonly version: 1;
  readonly revokedAtMs: number;
  readonly releasedLeases: number;
  readonly reason: RevocationReason;
}

type EventFamily =
  | "join"
  | "enrollment"
  | "host-label"
  | "host-name-pool"
  | "revocation"
  | "audit"
  | "viewer"
  | "viewer-profile"
  | "viewer-working-set"
  | "group-grants"
  | "team"
  | "team-write"
  | "export"
  | "source-binding"
  | "source-owner"
  | "source-give-back";

export function storedBody<T>(body: string, family: EventFamily): T {
  const value = parseStoredJson(body);
  if (
    typeof value !== "object" ||
    value === null ||
    !("version" in value) ||
    value.version !== 1
  )
    throw new HubStorageError(
      "invalid-database",
      `invalid stored Hub ${family} event`,
    );
  return value as T;
}

export function insertEvent(
  tx: Queries,
  family: EventFamily,
  entity: string,
  revision: number,
  binding: string,
  occurredAtMs: number,
  body: unknown,
) {
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('directory',${family},${entity},${revision},${binding},${occurredAtMs},${canonicalJson(body)})`);
}

/** The latest event of one entity with its revision. */
export function latestEvent<T>(
  tx: Queries,
  family: EventFamily,
  entity: string,
) {
  const row = first<{ revision: bigint; occurred_ms: bigint; body: string }>(
    tx,
    sql`SELECT revision,occurred_ms,body FROM event_record WHERE p='directory' AND family=${family}
      AND entity=${entity} ORDER BY revision DESC LIMIT 1`,
  );
  return (
    row && {
      occurredAtMs: storedInteger(row.occurred_ms, "event_record.occurred_ms"),
      revision: storedInteger(row.revision, "event_record.revision", 1),
      record: storedBody<T>(row.body, family),
    }
  );
}

export const readJoin = (tx: Queries, joinId: string) =>
  latestEvent<StoredJoin>(tx, "join", joinId);

export const readEnrollment = (tx: Queries, hostId: string) =>
  latestEvent<StoredEnrollment>(tx, "enrollment", hostId)?.record;

/** Incarnation advances also increment the grant revision. Recover only
 * through revisions that changed the incarnation and left the grant intact. */
export function grantContinues(
  tx: Queries,
  { hostId, grantRevision }: { hostId: string; grantRevision: number },
  originalRevision: bigint,
): boolean {
  if (originalRevision === BigInt(grantRevision)) return true;
  return !!first(
    tx,
    sql`SELECT 1 FROM event_record AS original
      WHERE original.p='directory' AND original.family='enrollment'
        AND original.entity=${hostId} AND original.revision=${originalRevision}
        AND original.revision<${grantRevision}
        AND NOT EXISTS (
          SELECT 1 FROM event_record AS e WHERE e.p=original.p AND e.family=original.family
            AND e.entity=original.entity AND e.revision>original.revision AND e.revision<=${grantRevision}
            AND json_remove(e.body,'$.boot','$.grantRevision')<>
              json_remove(original.body,'$.boot','$.grantRevision')
        )`,
  );
}

/** The one revocation that ended this generation of the host's enrollment. */
export function readRevocation(
  tx: Queries,
  hostId: string,
  generation: number,
): StoredRevocation | undefined {
  const row = first<{ body: string }>(
    tx,
    sql`SELECT body FROM event_record WHERE p='directory' AND family='revocation'
      AND entity=${hostId} AND binding=${String(generation)}`,
  );
  return row && storedBody<StoredRevocation>(row.body, "revocation");
}

/** Joins of this epoch that still wait for an answer or a redemption. */
export function openJoins(tx: Queries, recoveryEpoch: number, nowMs: number) {
  return tx
    .all<{ body: string }>(
      sql`SELECT body FROM event_record AS e WHERE p='directory' AND family='join'
        AND json_extract(body,'$.expiresAtMs')>${nowMs}
        AND revision=(SELECT max(revision) FROM event_record
          WHERE p='directory' AND family='join' AND entity=e.entity)
        ORDER BY occurred_ms,entity`,
    )
    .map(({ body }) => storedBody<StoredJoin>(body, "join"))
    .filter(
      (join) =>
        join.recoveryEpoch === recoveryEpoch &&
        (join.status === "pending" || join.status === "approved"),
    );
}

/** The latest event of every entity of a family. */
export function latestEvents<T>(
  tx: Queries,
  family: EventFamily,
  matching = sql`1=1`,
) {
  return tx
    .all<{ body: string }>(
      sql`SELECT body FROM event_record AS e WHERE p='directory' AND family=${family}
        AND ${matching} AND revision=(SELECT max(revision) FROM event_record
          WHERE p='directory' AND family=${family} AND entity=e.entity)
        ORDER BY entity`,
    )
    .map(({ body }) => storedBody<T>(body, family));
}

/** Every version of every entity in the family that `binding` names, oldest first. */
export function eventsOf<T>(tx: Queries, family: EventFamily, binding: string) {
  return tx
    .all<{ body: string }>(
      sql`SELECT body FROM event_record WHERE p='directory' AND family=${family}
        AND binding=${binding} ORDER BY entity,revision`,
    )
    .map(({ body }) => storedBody<T>(body, family));
}

export const readEnrollments = (tx: Queries) =>
  latestEvents<StoredEnrollment>(tx, "enrollment");

export function readCredential(
  tx: Queries,
  credentialId: string,
): StoredCredential | undefined {
  const row = first<{
    subject: string;
    secret_hash: string;
    kind: string;
    predecessor: string | null;
    scope_body: string;
    expires_ms: bigint;
    revoked_ms: bigint | null;
  }>(
    tx,
    sql`SELECT subject,secret_hash,kind,predecessor,scope_body,expires_ms,revoked_ms FROM credential
      WHERE p='directory' AND credential_id=${credentialId} AND kind IN ('host','host-staged')`,
  );
  if (!row) return undefined;
  const { generation, publicKey, keyFingerprint } = storedBody<
    Pick<StoredCredential, "generation" | "publicKey" | "keyFingerprint">
  >(row.scope_body, "enrollment");
  return {
    credentialId,
    hostId: row.subject,
    generation,
    publicKey,
    keyFingerprint,
    secretHash: row.secret_hash,
    staged: row.kind === "host-staged",
    predecessor: row.predecessor,
    expiresAtMs: storedInteger(row.expires_ms, "credential.expires_ms"),
    revokedAtMs:
      row.revoked_ms === null
        ? null
        : storedInteger(row.revoked_ms, "credential.revoked_ms"),
  };
}

export function insertCredential(
  tx: Queries,
  credential: Omit<StoredCredential, "revokedAtMs">,
) {
  const { generation, publicKey, keyFingerprint } = credential;
  const body = canonicalJson({
    version: 1,
    generation,
    publicKey,
    keyFingerprint,
  });
  tx.run(sql`INSERT INTO credential(p,credential_id,subject,secret_hash,kind,predecessor,scope_body,expires_ms)
    VALUES ('directory',${credential.credentialId},${credential.hostId},${credential.secretHash},
      ${credential.staged ? "host-staged" : "host"},${credential.predecessor},${body},${credential.expiresAtMs})`);
}

/** A key enrolls one live host at a time, staged replacements included. */
export function keyIsEnrolled(
  tx: Queries,
  keyFingerprint: string,
  nowMs: number,
) {
  return !!first(
    tx,
    sql`SELECT 1 FROM credential WHERE p='directory' AND kind IN ('host','host-staged')
      AND revoked_ms IS NULL AND expires_ms>${nowMs}
      AND json_extract(scope_body,'$.keyFingerprint')=${keyFingerprint} LIMIT 1`,
  );
}

/** A dispatcher runs work and an integration reports sources. Neither may hold
 * the other's access. */
export function scopeFits(
  role: StoredEnrollment["role"],
  scope: HostScope,
): boolean {
  return role === "integration"
    ? scope.queues.length === 0
    : !scope.integrationNamespaces?.length && !scope.sourceBindings?.length;
}

/** The sources a scope reports about, one key for each family of facts. */
const reportedSources = ({ sourceBindings = [] }: HostScope) =>
  sourceBindings.flatMap(({ sourceInstanceId, scope, factFamilies }) =>
    factFamilies
      .filter((family) => family !== "inventory")
      .map((family) => canonicalJson([sourceInstanceId, scope, family])),
  );

/** Whether another live connector already reports a source of this scope. One
 * source has one connector, so two can never disagree about its order. */
export function sourceIsReported(
  tx: Queries,
  hostId: string,
  scope: HostScope,
  nowMs: number,
): boolean {
  const wanted = new Set(reportedSources(scope));
  return (
    wanted.size > 0 &&
    readEnrollments(tx).some(
      (other) =>
        other.hostId !== hostId &&
        other.status === "active" &&
        other.grantExpiresAtMs > nowMs &&
        reportedSources(other.scope).some((source) => wanted.has(source)),
    )
  );
}

const namespaced = (kind: string, values: readonly string[] = []) =>
  values.map((value) => `${kind}:${value}`);

/** The source partitions whose facts this scope reaches, among those that
 * exist. A partition without a row holds no enabled revision to disable. */
function sourcePartitions(tx: Queries, scope: HostScope): string[] {
  const sources = new Set(
    scope.sourceBindings?.map(({ sourceInstanceId }) => sourceInstanceId),
  );
  if (!sources.size) return [];
  return tx
    .all<{ p: string; kind: string }>(
      sql`SELECT p,kind FROM partition_head WHERE kind IN ('repo','tracker')`,
    )
    .filter(({ p, kind }) => {
      const key = p.slice(kind.length + 1);
      const source = kind === "repo" ? parseStoredJson(key) : [key];
      return Array.isArray(source) && sources.has(source[0]);
    })
    .map(({ p }) => p);
}

/** The digest of everything the grant allows, as each partition stores it. */
function grantDigest(
  grant: Pick<
    StoredEnrollment,
    "role" | "hostKind" | "ownerEligible" | "totalSlots" | "scope"
  >,
): string {
  const { role, hostKind, ownerEligible, totalSlots, scope } = grant;
  return digestBytes(
    new TextEncoder().encode(
      canonicalJson({ role, hostKind, ownerEligible, totalSlots, scope }),
    ),
  );
}

/** The grant revision after the one the directory holds for this subject. */
export function nextGrantRevision(tx: Queries, subject: string): number {
  const row = first<{ grant_rev: bigint }>(
    tx,
    sql`SELECT grant_rev FROM access_revision WHERE p='directory' AND subject=${subject}`,
  );
  return row ? storedInteger(row.grant_rev, "grant revision", 1) + 1 : 1;
}

/** Record the enrollment at its next grant revision, with the propagation that
 * every partition holding the host's access must apply. */
export function writeEnrollment(
  tx: Queries,
  enrollment: Omit<StoredEnrollment, "version" | "grantRevision">,
  actor: string,
  nowMs: number,
): StoredEnrollment {
  const { hostId, scope } = enrollment;
  const grantRevision = nextGrantRevision(tx, hostId);
  const record: StoredEnrollment = { version: 1, ...enrollment, grantRevision };
  const recorded = directoryGrant({
    subject: hostId,
    revision: grantRevision,
    incarnation: record.boot,
    enabled: record.status === "active",
    expiresAtMs: record.grantExpiresAtMs,
    scopeDigest: grantDigest(record),
    scope: [
      ...namespaced("repository", scope.repositories),
      ...namespaced("queue", scope.queues),
      ...namespaced("namespace", scope.integrationNamespaces),
    ],
    destinations: [
      "work",
      hostPartition(hostId),
      ...sourcePartitions(tx, scope),
    ],
    actor,
    recordedAtMs: nowMs,
  }).decide(tx);
  if (!recorded.ok)
    throw new HubStorageError(
      "invalid-database",
      "the Hub enrollment and its grant disagree",
    );
  insertEvent(
    tx,
    "enrollment",
    hostId,
    grantRevision,
    String(record.generation),
    nowMs,
    record,
  );
  return record;
}
