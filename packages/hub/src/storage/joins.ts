// Scope: the decisions of a host join: start, approval and the one redemption
// (OP-ID-02, OP-ID-03 and OP-ID-05). Each is one directory decision.
import type { HostScope } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  identifier,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
} from "./connection.ts";
import {
  insertCredential,
  insertEvent,
  type JoinApproval,
  keyIsEnrolled,
  latestEvent,
  latestEvents,
  openJoins,
  readEnrollment,
  readEnrollments,
  readJoin,
  sourceIsReported,
  type StoredJoin,
  writeEnrollment,
} from "./enrollment-records.ts";
import { settleApprovedHostName } from "./host-names.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson } from "./records.ts";

const DAY = 86_400_000;
const JOIN_LIFETIME = 600_000;
const MAX_FAILURES = 5;
const MAX_OPEN_JOINS = 64;
const MAX_HOSTS = 200;
export const CREDENTIAL_LIFETIME = 90 * DAY;

export type NewJoin = Omit<
  StoredJoin,
  | "version"
  | "recoveryEpoch"
  | "attempts"
  | "startedAtMs"
  | "expiresAtMs"
  | "status"
  | "approval"
>;

export interface ApproveJoin {
  readonly userCode: string;
  readonly keyFingerprint: string;
  readonly encryptionKeyFingerprint: string;
  /** A subset of the requested scope. Omit it to approve all of it. */
  readonly scope?: HostScope;
  readonly ownerEligible: boolean;
  /** A revoked host whose identity this machine continues. */
  readonly rejoinHostId?: string;
  readonly newHostId: string;
  readonly redeemChallenge: string;
  readonly generateLabel?: () => string;
  readonly actor: string;
}

export interface RedeemJoin {
  readonly joinId: string;
  readonly boot: string;
  readonly credentialId: string;
  readonly credentialHash: string;
  /** A request that waited past its deadline leaves the approval unspent. */
  readonly isLate?: () => boolean;
}

function subset<T>(
  asked: readonly T[] = [],
  allowed: readonly T[] = [],
): boolean {
  const held = new Set(allowed.map(canonicalJson));
  return asked.every((value) => held.has(canonicalJson(value)));
}

function scopeWithin(scope: HostScope, allowed: HostScope): boolean {
  return (
    subset(scope.repositories, allowed.repositories) &&
    subset(scope.queues, allowed.queues) &&
    subset(scope.integrationNamespaces, allowed.integrationNamespaces) &&
    subset(scope.sourceBindings, allowed.sourceBindings)
  );
}

/** The checks that approval and redemption both make. */
function enrollmentConflict(
  tx: Queries,
  {
    hostId,
    generation,
    scope,
  }: Pick<JoinApproval, "hostId" | "generation" | "scope">,
  keyFingerprint: string,
  nowMs: number,
) {
  const prior = readEnrollment(tx, hostId);
  const active = readEnrollments(tx).filter(
    ({ status }) => status === "active",
  );
  return (
    (prior ? prior.generation + 1 : 1) !== generation ||
    prior?.status === "active" ||
    active.length >= MAX_HOSTS ||
    keyIsEnrolled(tx, keyFingerprint, nowMs) ||
    sourceIsReported(tx, hostId, scope, nowMs)
  );
}

/** The enrollment that would follow this host's last one. */
function nextGeneration(tx: Queries, hostId: string) {
  const prior = readEnrollment(tx, hostId);
  return prior && { hostId, generation: prior.generation + 1 };
}

/** Also those that ran out: a clock that is set back would open them again. */
const unusedApprovals = (tx: Queries, hostId: string, recoveryEpoch: number) =>
  latestEvents<StoredJoin>(
    tx,
    "join",
    sql`json_extract(body,'$.status')='approved' AND json_extract(body,'$.approval.hostId')=${hostId}`,
  ).filter((join) => join.recoveryEpoch === recoveryEpoch);

/** What an approval would give, or why it cannot be given. */
function approvalOf(
  tx: Queries,
  join: StoredJoin,
  input: ApproveJoin,
  recoveryEpoch: number,
  nowMs: number,
) {
  const { ownerEligible, actor, redeemChallenge, rejoinHostId } = input;
  const scope = input.scope ?? join.requestedScope;
  if (
    !scopeWithin(scope, join.requestedScope) ||
    (join.role === "integration" && ownerEligible)
  )
    return refuse("outside-scope");
  const identity = rejoinHostId
    ? nextGeneration(tx, rejoinHostId)
    : { hostId: input.newHostId, generation: 1 };
  if (!identity) return refuse("not-found");
  const { hostId, generation } = identity;
  // Two computers for one host: who revokes the one would end the other.
  if (
    unusedApprovals(tx, hostId, recoveryEpoch).length > 0 ||
    enrollmentConflict(
      tx,
      { hostId, generation, scope },
      join.keyFingerprint,
      nowMs,
    )
  )
    return refuse("host-conflict");
  const label = settleApprovedHostName(tx, {
    join,
    rejoinHostId,
    recoveryEpoch,
    nowMs,
    generateLabel: input.generateLabel,
  });
  if (!label) return refuse("host-conflict");
  return {
    ...changed,
    approval: {
      hostId,
      generation,
      scope,
      label,
      actor,
      redeemChallenge,
      ownerEligible,
    },
  };
}

/** The approved join, while one redemption is still open to it. */
function redeemable(
  tx: Queries,
  joinId: string,
  recoveryEpoch: number,
  nowMs: number,
) {
  const stored = readJoin(tx, joinId);
  if (!stored) return undefined;
  const { record: join, revision } = stored;
  return join.approval &&
    join.status === "approved" &&
    join.recoveryEpoch === recoveryEpoch &&
    join.expiresAtMs > nowMs
    ? { join, revision, approval: join.approval }
    : undefined;
}

/** Store a join's next state and who decided it. */
function saveJoin(
  tx: Queries,
  {
    record,
    revision,
  }: { readonly record: StoredJoin; readonly revision: number },
  next: StoredJoin,
  decision: { readonly actor: string; readonly action: string },
  nowMs: number,
) {
  const { joinId, pollTokenHash } = record;
  insertEvent(tx, "join", joinId, revision + 1, pollTokenHash, nowMs, next);
  insertEvent(tx, "audit", joinId, revision + 1, "join", nowMs, {
    version: 1,
    ...decision,
    target: joinId,
    decision: next.status,
    recordedAtMs: nowMs,
    revision: revision + 1,
  });
}

/** Deny every join that was approved for this host and not redeemed yet. */
export function withdrawApprovals(
  tx: Queries,
  hostId: string,
  actor: string,
  recoveryEpoch: number,
  nowMs: number,
): boolean {
  const approved = unusedApprovals(tx, hostId, recoveryEpoch);
  for (const { joinId } of approved) {
    const stored = readJoin(tx, joinId);
    if (stored)
      saveJoin(
        tx,
        stored,
        { ...stored.record, status: "denied" },
        { actor, action: "join.withdraw" },
        nowMs,
      );
  }
  return approved.length > 0;
}

export function joinOperations(
  mutate: RecoveryMutation,
  read: Queries,
  recoveryEpoch: number,
  now: () => number,
) {
  const clock = () => safeInteger(now(), "Hub clock");

  return {
    /** Store one join attempt. Its code and poll token stay unique while open. */
    startJoin(join: NewJoin) {
      identifier(join.joinId);
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const open = openJoins(tx, recoveryEpoch, nowMs);
        if (open.length >= MAX_OPEN_JOINS) return refuse("rate-limited");
        if (open.some(({ userCode }) => userCode === join.userCode))
          return refuse("host-conflict");
        const record: StoredJoin = {
          ...join,
          version: 1,
          recoveryEpoch,
          attempts: 0,
          startedAtMs: nowMs,
          expiresAtMs: nowMs + JOIN_LIFETIME,
          status: "pending",
          approval: null,
        };
        insertEvent(
          tx,
          "join",
          join.joinId,
          1,
          join.pollTokenHash,
          nowMs,
          record,
        );
        return { ...changed, join: record };
      });
    },

    openJoins: () => readQuery(() => openJoins(read, recoveryEpoch, clock())),

    /** A join of this epoch. A restore ends the joins that were under way. */
    findJoin(joinId: string): StoredJoin | undefined {
      const join = readQuery(() => readJoin(read, joinId))?.record;
      return join?.recoveryEpoch === recoveryEpoch ? join : undefined;
    },

    /**
     * Approve the join that shows this code. Both fingerprints must match what
     * the joining host displays. Each mismatch is recorded against the join,
     * and the fifth locks it.
     */
    approveJoin(input: ApproveJoin) {
      const { actor } = input;
      identifier(actor);
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const open = openJoins(tx, recoveryEpoch, nowMs).find(
          ({ userCode, status }) =>
            userCode === input.userCode && status === "pending",
        );
        const stored = open && readJoin(tx, open.joinId);
        if (!stored) return refuse("not-found");
        const { record: join, revision } = stored;
        function save(next: StoredJoin) {
          saveJoin(
            tx,
            { record: join, revision },
            next,
            { actor, action: "join.approve" },
            nowMs,
          );
          return { ...changed, join: next };
        }
        if (
          join.keyFingerprint !== input.keyFingerprint ||
          join.encryptionKeyFingerprint !== input.encryptionKeyFingerprint
        ) {
          const attempts = join.attempts + 1;
          return save({
            ...join,
            attempts,
            status: attempts >= MAX_FAILURES ? "denied" : "pending",
          });
        }
        const granted = approvalOf(tx, join, input, recoveryEpoch, nowMs);
        return granted.ok
          ? save({ ...join, status: "approved", approval: granted.approval })
          : granted;
      });
    },

    /**
     * Spend an approval once: consume the join and create the enrollment, its
     * credential, its first incarnation and the grant in one decision. Every
     * check of the approval is made again.
     */
    redeemJoin(input: RedeemJoin) {
      const { joinId, boot, credentialId, credentialHash } = input;
      identifier(boot);
      return mutate("directory", [], (tx) => {
        if (input.isLate?.()) return refuse("deadline-passed");
        const nowMs = clock();
        const open = redeemable(tx, joinId, recoveryEpoch, nowMs);
        if (!open) return refuse("not-found");
        const { join, approval } = open;
        const { hostId, generation, ownerEligible, scope } = approval;
        const { keyFingerprint, publicKey, role, hostKind, totalSlots } = join;
        const label = approval.label ?? join.label;
        if (enrollmentConflict(tx, approval, keyFingerprint, nowMs))
          return refuse("host-conflict");
        if (
          first(
            tx,
            sql`SELECT 1 FROM incarnation_history WHERE p='directory' AND host_id=${hostId} AND boot=${boot}`,
          )
        )
          return refuse("incarnation-fenced");
        insertEvent(
          tx,
          "join",
          joinId,
          open.revision + 1,
          join.pollTokenHash,
          nowMs,
          { ...join, status: "redeemed" },
        );
        const expiresAtMs = nowMs + CREDENTIAL_LIFETIME;
        insertCredential(tx, {
          credentialId,
          hostId,
          generation,
          publicKey,
          keyFingerprint,
          secretHash: credentialHash,
          staged: false,
          predecessor: null,
          expiresAtMs,
        });
        tx.run(
          sql`INSERT INTO incarnation_history(p,host_id,boot) VALUES ('directory',${hostId},${boot})`,
        );
        const enrollment = writeEnrollment(
          tx,
          {
            hostId,
            generation,
            credentialId,
            credentialHash,
            keyFingerprint,
            boot,
            role,
            hostKind,
            ownerEligible,
            totalSlots,
            label,
            scope,
            grantExpiresAtMs: expiresAtMs,
            status: "active",
          },
          approval.actor,
          nowMs,
        );
        const profile = canonicalJson({ version: 1, label, role });
        tx.run(sql`INSERT INTO host_profile(p,host_id,host_kind,slots,revision,config_rev,profile)
          VALUES ('directory',${hostId},${hostKind},${totalSlots},${enrollment.grantRevision},1,${profile})
          ON CONFLICT(p,host_id) DO UPDATE SET host_kind=excluded.host_kind,slots=excluded.slots,
            revision=excluded.revision,config_rev=config_rev+1,profile=excluded.profile`);
        const priorLabel = latestEvent<{ version: 1; label: string }>(
          tx,
          "host-label",
          hostId,
        );
        if (priorLabel && priorLabel.record.label !== label) {
          insertEvent(
            tx,
            "host-label",
            hostId,
            priorLabel.revision + 1,
            hostId,
            nowMs,
            { version: 1, label },
          );
        }
        return { ...changed, enrollment };
      });
    },
  };
}
