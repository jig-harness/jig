// Scope: the decisions on an enrolled host after its join: a new process
// incarnation, a replacement credential, a changed or revoked grant, and the
// request nonces that stop a signature from counting twice (OP-ID-06 to
// OP-ID-09). Each grant change also records what every partition must apply.
import type { HostScope } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import {
  insertCredential,
  insertEvent,
  keyIsEnrolled,
  readCredential,
  readEnrollment,
  readEnrollments,
  readRevocation,
  type RevocationReason,
  type StoredCredential,
  type StoredEnrollment,
  writeEnrollment,
} from "./enrollment-records.ts";
import { CREDENTIAL_LIFETIME } from "./joins.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { checkReplay, conflict, replayIdentity, saveReplay } from "./replay.ts";

const ROTATION_WINDOW = 14 * 86_400_000;
const HOUR = 3_600_000;
const MAX_REFRESHES_PER_HOUR = 6;

export interface StageCredential {
  readonly credentialId: string;
  readonly boot: string;
  readonly messageId: string;
  readonly idempotencyKey: string;
  /** The request as the host sent it. A reused key must repeat it. */
  readonly payload: unknown;
  readonly newKey?: {
    readonly publicKey: string;
    readonly keyFingerprint: string;
  };
  readonly replacement: {
    readonly credentialId: string;
    readonly secretHash: string;
    readonly sealedCredential?: string;
  };
}

/** What `credential.refresh` answers, and answers again for the same key. */
export interface StagedCredential {
  readonly credentialId: string;
  readonly grantRevision: number;
  readonly grantExpiresAtMs: number;
  readonly rotatedKey: boolean;
  readonly sealedCredential?: string;
  readonly priorCredentialGraceEndsAtMs: number;
}

function activeBoot(tx: Queries, hostId: string): string | undefined {
  return first<{ boot: string }>(
    tx,
    sql`SELECT boot FROM incarnation_history WHERE p='directory' AND host_id=${hostId} AND retired_ms IS NULL`,
  )?.boot;
}

/** A credential and the enrollment it belongs to. A credential of an earlier
 * generation never reads the enrollment that followed it. */
function enrolled(tx: Queries, credentialId: string) {
  const credential = readCredential(tx, credentialId);
  const enrollment = credential && readEnrollment(tx, credential.hostId);
  if (!credential || !enrollment) return undefined;
  const live =
    enrollment.status === "active" &&
    enrollment.generation === credential.generation;
  return { credential, enrollment, live };
}

function liveCredential(tx: Queries, credentialId: string, nowMs: number) {
  const found = enrolled(tx, credentialId);
  return found?.live &&
    found.credential.revokedAtMs === null &&
    found.credential.expiresAtMs > nowMs
    ? found
    : undefined;
}

/** Keep what an enrollment event holds besides its version and revision. */
function terms(enrollment: StoredEnrollment) {
  const { version: _version, grantRevision: _revision, ...rest } = enrollment;
  return rest;
}

function revokeCredentials(
  tx: Queries,
  hostId: string,
  nowMs: number,
  keep?: string,
) {
  tx.run(sql`UPDATE credential SET revoked_ms=${nowMs} WHERE p='directory' AND subject=${hostId}
    AND kind IN ('host','host-staged') AND revoked_ms IS NULL AND credential_id<>${keep ?? ""}`);
}

function heldOwnerLeases(tx: Queries, hostId: string, nowMs: number): number {
  const row = first<{ held: bigint }>(
    tx,
    sql`SELECT count(*) AS held FROM owner_lease WHERE p='work' AND host_id=${hostId}
      AND released_ms IS NULL AND expires_ms>${nowMs}`,
  );
  return storedInteger(row?.held, "held owner leases");
}

function incarnationOperations(mutate: RecoveryMutation, clock: () => number) {
  return {
    /**
     * Make `boot` the host's one active incarnation in place of `previous`.
     * The incarnation already active is accepted again, so a lost reply costs
     * nothing. A retired incarnation never returns.
     */
    advanceIncarnation(
      credentialId: string,
      boot: string,
      previous: string | undefined,
    ) {
      identifier(boot);
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const found = liveCredential(tx, credentialId, nowMs);
        if (!found) return refuse("credential-revoked");
        const { enrollment } = found;
        const { hostId } = enrollment;
        const known = first<{ retired_ms: bigint | null }>(
          tx,
          sql`SELECT retired_ms FROM incarnation_history WHERE p='directory' AND host_id=${hostId} AND boot=${boot}`,
        );
        if (known) {
          const retired =
            previous === undefined || previous === boot
              ? undefined
              : first<{ retired_ms: bigint | null }>(
                  tx,
                  sql`SELECT retired_ms FROM incarnation_history WHERE p='directory' AND host_id=${hostId} AND boot=${previous}`,
                );
          if (
            known.retired_ms !== null ||
            (previous !== undefined &&
              previous !== boot &&
              (!retired || retired.retired_ms === null))
          )
            return refuse("incarnation-fenced");
          return {
            ...unchanged,
            enrollment,
            ...(retired ? { fencedIncarnation: previous } : {}),
          };
        }
        if (!previous || activeBoot(tx, hostId) !== previous)
          return refuse("incarnation-fenced");
        tx.run(sql`UPDATE incarnation_history SET retired_ms=${nowMs}
          WHERE p='directory' AND host_id=${hostId} AND boot=${previous}`);
        tx.run(
          sql`INSERT INTO incarnation_history(p,host_id,boot) VALUES ('directory',${hostId},${boot})`,
        );
        return {
          ...changed,
          fencedIncarnation: previous,
          enrollment: writeEnrollment(
            tx,
            { ...terms(enrollment), boot },
            hostId,
            nowMs,
          ),
        };
      });
    },
  };
}

function credentialOperations(mutate: RecoveryMutation, clock: () => number) {
  return {
    /**
     * Stage the one replacement of a credential in its last 14 days. A later
     * request overwrites a replacement that was never used. The old credential
     * keeps its own expiry.
     */
    stageCredential(input: StageCredential) {
      const { newKey, replacement } = input;
      return mutate("directory", [], (tx, opId) => {
        const nowMs = clock();
        const found = liveCredential(tx, input.credentialId, nowMs);
        if (!found) return refuse("credential-revoked");
        const { credential, enrollment } = found;
        const { hostId, generation } = credential;
        if (activeBoot(tx, hostId) !== input.boot)
          return refuse("incarnation-fenced");
        const identity = replayIdentity(
          hostId,
          "OP-ID-07",
          { id: input.messageId, idempotencyKey: input.idempotencyKey },
          input.payload,
          nowMs,
        );
        const replay = checkReplay(tx, identity, "directory");
        if (replay.kind === "conflict") return conflict("key-reused");
        if (replay.kind === "prior") {
          const prior = replay.outcome as StagedCredential;
          // A newer request replaced this one, so its answer names a
          // credential that no longer exists.
          return readCredential(tx, prior.credentialId)
            ? { ...unchanged, staged: prior }
            : conflict("key-reused");
        }
        if (
          credential.staged ||
          credential.expiresAtMs - nowMs > ROTATION_WINDOW
        )
          return refuse("outside-scope");
        const recent = first<{ count: bigint }>(
          tx,
          sql`SELECT count(*) AS count FROM replay WHERE caller=${hostId} AND operation='OP-ID-07'
            AND received_ms>${nowMs - HOUR}`,
        );
        if (
          storedInteger(recent?.count, "credential refreshes") >=
          MAX_REFRESHES_PER_HOUR
        )
          return refuse("rate-limited");
        tx.run(sql`DELETE FROM credential WHERE p='directory' AND subject=${hostId} AND kind='host-staged'
          AND revoked_ms IS NULL`);
        if (newKey && keyIsEnrolled(tx, newKey.keyFingerprint, nowMs))
          return refuse("host-conflict");
        const expiresAtMs = nowMs + CREDENTIAL_LIFETIME;
        insertCredential(tx, {
          credentialId: replacement.credentialId,
          hostId,
          generation,
          publicKey: newKey?.publicKey ?? credential.publicKey,
          keyFingerprint: newKey?.keyFingerprint ?? credential.keyFingerprint,
          secretHash: replacement.secretHash,
          staged: true,
          predecessor: credential.credentialId,
          expiresAtMs,
        });
        const { sealedCredential } = replacement;
        const staged: StagedCredential = {
          credentialId: replacement.credentialId,
          grantRevision: enrollment.grantRevision,
          grantExpiresAtMs: expiresAtMs,
          rotatedKey: newKey !== undefined,
          ...(sealedCredential ? { sealedCredential } : {}),
          priorCredentialGraceEndsAtMs: credential.expiresAtMs,
        };
        saveReplay(tx, identity, "directory", opId, staged);
        return { ...changed, staged };
      });
    },

    /** The first authenticated use of a replacement ends its predecessor. */
    activateCredential(credentialId: string) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const found = liveCredential(tx, credentialId, nowMs);
        if (!found) return refuse("credential-revoked");
        const { credential, enrollment } = found;
        const { hostId } = credential;
        if (!credential.staged) return unchanged;
        tx.run(
          sql`UPDATE credential SET kind='host' WHERE p='directory' AND credential_id=${credentialId}`,
        );
        revokeCredentials(tx, hostId, nowMs, credentialId);
        writeEnrollment(
          tx,
          {
            ...terms(enrollment),
            credentialId,
            credentialHash: credential.secretHash,
            keyFingerprint: credential.keyFingerprint,
            grantExpiresAtMs: credential.expiresAtMs,
          },
          hostId,
          nowMs,
        );
        return changed;
      });
    },
  };
}

function grantOperations(mutate: RecoveryMutation, clock: () => number) {
  return {
    /** Replace what an enrolled host may do. The prior revision ends with it. */
    changeHostGrant(input: {
      readonly hostId: string;
      readonly scope: HostScope;
      readonly ownerEligible: boolean;
      readonly actor: string;
    }) {
      const { hostId, scope, ownerEligible, actor } = input;
      return mutate("directory", [], (tx) => {
        const enrollment = readEnrollment(tx, hostId);
        if (enrollment?.status !== "active") return refuse("not-found");
        if (enrollment.role === "integration" && ownerEligible)
          return refuse("outside-scope");
        return {
          ...changed,
          enrollment: writeEnrollment(
            tx,
            { ...terms(enrollment), scope, ownerEligible },
            actor,
            clock(),
          ),
        };
      });
    },

    /**
     * End one enrollment: its credentials and its grant. The caller may report
     * the revocation only after every partition applied the new revision.
     * `credentialId` names the enrollment by a credential it once held, so a
     * late leave cannot reach the enrollment that followed.
     */
    revokeHost(
      target: { readonly hostId: string } | { readonly credentialId: string },
      reason: RevocationReason,
      actor?: string,
    ) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const credential =
          "credentialId" in target
            ? readCredential(tx, target.credentialId)
            : undefined;
        const hostId = "hostId" in target ? target.hostId : credential?.hostId;
        const enrollment = hostId ? readEnrollment(tx, hostId) : undefined;
        if (!hostId || !enrollment) return refuse("not-found");
        const generation = credential?.generation ?? enrollment.generation;
        const prior = readRevocation(tx, hostId, generation);
        if (prior) return { ...unchanged, hostId, revocation: prior };
        if (
          enrollment.status !== "active" ||
          enrollment.generation !== generation
        )
          throw new HubStorageError(
            "invalid-database",
            "a revoked Hub enrollment has no revocation",
          );
        // A key that rotation replaced no longer speaks for the host.
        if (credential && credential.revokedAtMs !== null)
          return refuse("credential-revoked");
        const releasedLeases = heldOwnerLeases(tx, hostId, nowMs);
        revokeCredentials(tx, hostId, nowMs);
        tx.run(sql`UPDATE incarnation_history SET retired_ms=${nowMs}
          WHERE p='directory' AND host_id=${hostId} AND retired_ms IS NULL`);
        const { grantRevision } = writeEnrollment(
          tx,
          { ...terms(enrollment), status: "revoked" },
          actor ?? hostId,
          nowMs,
        );
        const revocation = {
          version: 1,
          revokedAtMs: nowMs,
          releasedLeases,
          reason,
        } as const;
        insertEvent(
          tx,
          "revocation",
          hostId,
          grantRevision,
          String(generation),
          nowMs,
          revocation,
        );
        return { ...changed, hostId, revocation };
      });
    },
  };
}

export interface RequestNonce {
  readonly credentialId: string;
  readonly nonce: string;
  readonly retainUntilAtMs: number;
}

/** Remember a verified request nonce on this coordinator's disk alone. A
 * database from an earlier moment serves only under a higher recovery epoch,
 * which every signature covers, so a forgotten nonce cannot be used again. */
export function insertNonce(
  db: Queries,
  { credentialId, nonce, retainUntilAtMs }: RequestNonce,
  nowMs: number,
): boolean {
  db.run(
    sql`DELETE FROM signature_nonce WHERE p='directory' AND expires_ms<${nowMs}`,
  );
  return (
    db.all(
      sql`INSERT INTO signature_nonce(p,key_id,nonce,expires_ms)
        VALUES ('directory',${identifier(credentialId)},${identifier(nonce)},${safeInteger(retainUntilAtMs, "nonce retention")})
        ON CONFLICT DO NOTHING RETURNING nonce`,
    ).length === 1
  );
}

export interface HostCredentialView {
  readonly credential: StoredCredential;
  readonly enrollment: StoredEnrollment;
  readonly incarnation: string;
  readonly live: boolean;
}

export function enrolledHostOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) {
  const clock = () => safeInteger(now(), "Hub clock");
  const decisions = Object.assign(
    incarnationOperations(mutate, clock),
    credentialOperations(mutate, clock),
    grantOperations(mutate, clock),
  );
  return Object.assign(decisions, {
    findCredential: (credentialId: string): HostCredentialView | undefined =>
      readQuery(() => {
        const found = enrolled(read, credentialId);
        return (
          found && {
            ...found,
            // A revoked enrollment keeps its last incarnation on record.
            incarnation: found.enrollment.boot,
          }
        );
      }),

    enrollments: () => readQuery(() => readEnrollments(read)),
  });
}
