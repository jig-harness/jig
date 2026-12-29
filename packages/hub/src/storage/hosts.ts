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
  withDispensable,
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
  type StoredRevocation,
  scopeFits,
  sourceIsReported,
  type StoredCredential,
  type StoredEnrollment,
  writeEnrollment,
} from "./enrollment-records.ts";
import { OPEN_EFFECT, revokedEvidence } from "./records.ts";
import { CREDENTIAL_LIFETIME, withdrawApprovals } from "./joins.ts";
import {
  forgetHostPackages,
  keepHostPackages,
  type SaidPackages,
  packageWords,
} from "./claim-facts.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  checkReplay,
  conflict,
  type ReplayIdentity,
  replayIdentity,
  saveReplay,
} from "./replay.ts";

const ROTATION_WINDOW = 14 * 86_400_000;
const HOUR = 3_600_000;
const MAX_REFRESHES_PER_HOUR = 6;

interface StageCredential {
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
interface StagedCredential {
  readonly credentialId: string;
  readonly grantRevision: number;
  readonly grantExpiresAtMs: number;
  readonly rotatedKey: boolean;
  readonly sealedCredential?: string;
  readonly priorCredentialGraceEndsAtMs: number;
}

function incarnation(tx: Queries, hostId: string, boot: string) {
  return first<{ retired_ms: bigint | null }>(
    tx,
    sql`SELECT retired_ms FROM incarnation_history WHERE p='directory' AND host_id=${hostId} AND boot=${boot}`,
  );
}

const isActive = (tx: Queries, hostId: string, boot: string) =>
  incarnation(tx, hostId, boot)?.retired_ms === null;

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

/** A hello from an incarnation this host already used: the active one again,
 * which may name the one it replaced, or one that is gone for good. */
function repeatedIncarnation(
  tx: Queries,
  hostId: string,
  boot: string,
  previous: string | undefined,
) {
  if (!isActive(tx, hostId, boot)) return refuse("incarnation-fenced");
  if (previous === undefined || previous === boot) return unchanged;
  const replaced = incarnation(tx, hostId, previous);
  return replaced && replaced.retired_ms !== null
    ? { ...unchanged, fencedIncarnation: previous }
    : refuse("incarnation-fenced");
}

function incarnationOperations(mutate: RecoveryMutation, clock: () => number) {
  const words = packageWords(mutate);
  return {
    /**
     * Make `boot` the host's one active incarnation in place of `previous`.
     * The incarnation already active is accepted again, so a lost reply costs
     * nothing. A retired incarnation never returns.
     */
    async advanceIncarnation(
      credentialId: string,
      boot: string,
      previous: string | undefined,
      packages?: SaidPackages,
    ) {
      identifier(boot);
      let isRefused = false;
      let turn = 0;
      const hello = {};
      const decided = withDispensable((dispensable) =>
        mutate("directory", [], (tx) => {
          const nowMs = clock();
          turn = words.turn();
          /** No fault in these facts refuses the hello. */
          const keepPackages = (hostId: string) =>
            packages &&
            dispensable(
              () => keepHostPackages(tx, hostId, boot, packages, nowMs),
              () => forgetHostPackages(tx, hostId, boot),
              () => {
                isRefused = true;
                words.doubt(hello, hostId, boot);
                return false;
              },
            );
          const found = liveCredential(tx, credentialId, nowMs);
          if (!found) return refuse("credential-revoked");
          const { enrollment } = found;
          const { hostId } = enrollment;
          if (incarnation(tx, hostId, boot)) {
            const repeated = repeatedIncarnation(tx, hostId, boot, previous);
            if (!repeated.ok) return repeated;
            const isNews = keepPackages(hostId);
            return { ...repeated, ...(isNews ? changed : {}), enrollment };
          }
          if (!previous || !isActive(tx, hostId, previous))
            return refuse("incarnation-fenced");
          tx.run(sql`UPDATE incarnation_history SET retired_ms=${nowMs}
          WHERE p='directory' AND host_id=${hostId} AND boot=${previous}`);
          tx.run(
            sql`INSERT INTO incarnation_history(p,host_id,boot) VALUES ('directory',${hostId},${boot})`,
          );
          keepPackages(hostId);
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
        }),
      );
      try {
        const decision = await decided;
        if (packages && decision.ok)
          words.heard(decision.enrollment.hostId, boot, turn, isRefused);
        return decision;
      } finally {
        words.settled(hello);
      }
    },
  };
}

/** The answer a repeated idempotency key gets. A newer request may have
 * replaced that credential, and then its old answer names nothing. */
function repeatedRefresh(tx: Queries, identity: ReplayIdentity) {
  const replay = checkReplay(tx, identity, "directory");
  if (replay.kind === "new") return undefined;
  if (replay.kind === "conflict") return conflict("key-reused");
  const staged = replay.outcome as StagedCredential;
  return readCredential(tx, staged.credentialId)
    ? { ...unchanged, staged }
    : conflict("key-reused");
}

function refreshRefusal(
  tx: Queries,
  credential: StoredCredential,
  nowMs: number,
) {
  if (credential.staged || credential.expiresAtMs - nowMs > ROTATION_WINDOW)
    return refuse("outside-scope");
  const recent = first<{ count: bigint }>(
    tx,
    sql`SELECT count(*) AS count FROM replay WHERE caller=${credential.hostId}
      AND operation='OP-ID-07' AND received_ms>${nowMs - HOUR}`,
  );
  return storedInteger(recent?.count, "credential refreshes") >=
    MAX_REFRESHES_PER_HOUR
    ? refuse("rate-limited")
    : undefined;
}

/** Put the replacement in place of one that was never used. */
function replaceStaged(
  tx: Queries,
  credential: StoredCredential,
  { newKey, replacement }: Pick<StageCredential, "newKey" | "replacement">,
  nowMs: number,
) {
  const { hostId, generation, publicKey, keyFingerprint } = credential;
  tx.run(sql`DELETE FROM credential WHERE p='directory' AND subject=${hostId} AND kind='host-staged'
    AND revoked_ms IS NULL`);
  if (newKey && keyIsEnrolled(tx, newKey.keyFingerprint, nowMs))
    return refuse("host-conflict");
  insertCredential(tx, {
    credentialId: replacement.credentialId,
    hostId,
    generation,
    ...(newKey ?? { publicKey, keyFingerprint }),
    secretHash: replacement.secretHash,
    staged: true,
    predecessor: credential.credentialId,
    expiresAtMs: nowMs + CREDENTIAL_LIFETIME,
  });
  return changed;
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
        const { hostId } = credential;
        if (!isActive(tx, hostId, input.boot))
          return refuse("incarnation-fenced");
        const identity = replayIdentity(
          hostId,
          "OP-ID-07",
          { id: input.messageId, idempotencyKey: input.idempotencyKey },
          input.payload,
          nowMs,
        );
        const answered =
          repeatedRefresh(tx, identity) ??
          refreshRefusal(tx, credential, nowMs);
        if (answered) return answered;
        const replaced = replaceStaged(tx, credential, input, nowMs);
        if (!replaced.ok) return replaced;
        const { sealedCredential } = replacement;
        const staged: StagedCredential = {
          credentialId: replacement.credentialId,
          grantRevision: enrollment.grantRevision,
          grantExpiresAtMs: nowMs + CREDENTIAL_LIFETIME,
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

type RevocationTarget =
  | { readonly hostId: string }
  | { readonly credentialId: string };

/** The enrollment a revocation names: the host's current one, or the one that
 * a credential belonged to. */
function enrollmentToRevoke(tx: Queries, target: RevocationTarget) {
  const credential =
    "credentialId" in target
      ? readCredential(tx, target.credentialId)
      : undefined;
  const hostId = "hostId" in target ? target.hostId : credential?.hostId;
  const enrollment =
    hostId === undefined ? undefined : readEnrollment(tx, hostId);
  if (!enrollment) return undefined;
  const generation = credential?.generation ?? enrollment.generation;
  const live =
    enrollment.status === "active" && enrollment.generation === generation;
  return { credential, enrollment, generation, live };
}

/** Give every open effect of a host to the owner. Its targets stay held. */
function escalateOpenEffects(tx: Queries, hostId: string): boolean {
  const open = tx.all<{ reservation: string; evidence: string }>(
    sql`SELECT e.reservation,e.evidence FROM effect AS e JOIN attempt AS a
      ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
      WHERE e.p='work' AND a.host_id=${hostId}
      AND e.status IN (SELECT value FROM json_each(${JSON.stringify(OPEN_EFFECT)}))`,
  );
  for (const { reservation, evidence } of open)
    tx.run(
      sql`UPDATE effect SET status='escalated',evidence=${revokedEvidence(evidence)}
        WHERE p='work' AND reservation=${reservation}`,
    );
  return open.length > 0;
}

const revocationOf = (
  revokedAtMs: number,
  releasedLeases: number,
  reason: RevocationReason,
): StoredRevocation => ({ version: 1, revokedAtMs, releasedLeases, reason });

function grantOperations(
  mutate: RecoveryMutation,
  recoveryEpoch: number,
  clock: () => number,
) {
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
        if (
          !scopeFits(enrollment.role, scope) ||
          (enrollment.role === "integration" && ownerEligible)
        )
          return refuse("outside-scope");
        const nowMs = clock();
        if (sourceIsReported(tx, hostId, scope, nowMs))
          return refuse("host-conflict");
        return {
          ...changed,
          enrollment: writeEnrollment(
            tx,
            { ...terms(enrollment), scope, ownerEligible },
            actor,
            nowMs,
          ),
        };
      });
    },

    /**
     * End one enrollment: its credentials and its grant. The caller may report
     * the revocation only after every partition applied the new revision.
     * An administrator's revocation also escalates the open effects of the
     * host, each time, because a host that is gone can settle none of them.
     * `credentialId` names the enrollment by a credential it once held, so a
     * late leave cannot reach the enrollment that followed.
     */
    revokeHost(
      target: RevocationTarget,
      reason: RevocationReason,
      actor?: string,
    ) {
      return mutate("directory", ["work"], (tx) => {
        const nowMs = clock();
        const found = enrollmentToRevoke(tx, target);
        // A host that leaves keeps the approval to join again. An
        // administrator's revocation ends that too.
        const withdrawn =
          "hostId" in target &&
          withdrawApprovals(
            tx,
            target.hostId,
            actor ?? target.hostId,
            recoveryEpoch,
            nowMs,
          );
        if (!found)
          return withdrawn
            ? {
                ...changed,
                alreadyRevoked: false,
                hostId: target.hostId,
                revocation: revocationOf(nowMs, 0, reason),
              }
            : refuse("not-found");
        const { credential, enrollment, generation } = found;
        const { hostId } = enrollment;
        const prior = readRevocation(tx, hostId, generation);
        if (prior) {
          const escalated =
            "hostId" in target && escalateOpenEffects(tx, hostId);
          return {
            ...(withdrawn || escalated ? changed : unchanged),
            alreadyRevoked: !withdrawn,
            hostId,
            revocation: prior,
          };
        }
        if (!found.live)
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
        const revocation = revocationOf(nowMs, releasedLeases, reason);
        insertEvent(
          tx,
          "revocation",
          hostId,
          grantRevision,
          String(generation),
          nowMs,
          revocation,
        );
        // A replay takes these rows only after those that end the grant.
        if ("hostId" in target) escalateOpenEffects(tx, hostId);
        return { ...changed, alreadyRevoked: false, hostId, revocation };
      });
    },
  };
}

export interface RequestNonce {
  readonly credentialId: string;
  readonly nonce: string;
  readonly retainUntilAtMs: number;
}

/** Throw for a nonce that `insertNonce` could not keep. */
export function checkNonce(nonce: RequestNonce) {
  identifier(nonce.credentialId);
  identifier(nonce.nonce);
  safeInteger(nonce.retainUntilAtMs, "nonce retention");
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

interface HostCredentialView {
  readonly credential: StoredCredential;
  readonly enrollment: StoredEnrollment;
  readonly incarnation: string;
  readonly live: boolean;
}

export function enrolledHostOperations(
  mutate: RecoveryMutation,
  read: Queries,
  recoveryEpoch: number,
  now: () => number,
) {
  const clock = () => safeInteger(now(), "Hub clock");
  const decisions = Object.assign(
    incarnationOperations(mutate, clock),
    credentialOperations(mutate, clock),
    grantOperations(mutate, recoveryEpoch, clock),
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
