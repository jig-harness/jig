// Scope: the single writer's owner lease of a repository (OP-HOST-09): who may
// take it, the former owner's drain, the next generation, the replay of a
// request whose answer was lost, and its renewal (OP-HOST-05).
import type { GatheredMutation } from "./gathered-decisions.ts";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  isIdentifier,
  type Queries,
  refuse,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { readEnrollment } from "./enrollment-records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  type CheckedHost,
  decidedNow,
  hostGrantMatches,
  parseStoredJson,
  quarantined,
} from "./records.ts";
import {
  checkReplay,
  conflict,
  grantStale,
  instanceGenerationMatches,
  type KeyedRequest,
  replayIdentity,
  saveReplay,
} from "./replay.ts";

/** How long an ended owner lease still keeps another owner out. */
export const OWNER_DRAIN_MS = 60_000;

export interface OwnerLease extends CheckedHost {
  readonly repository: string;
  readonly leaseId: string;
  readonly expiresAtMs: number;
}

export interface KeyedOwnerLease extends OwnerLease, KeyedRequest {
  readonly authorityGeneration: number;
}

export interface HeldOwnerLease {
  readonly ownerLeaseId: string;
  readonly repo: string;
  readonly ownerGeneration: number;
}

/** The owner lease pinned by the Hub when it records a duty offer. */
export type OwnerDuty = HeldOwnerLease;
export type OwnerProof = Partial<Omit<HeldOwnerLease, "repo">>;

export function isOwnerDuty(value: unknown): value is OwnerDuty {
  return (
    typeof value === "object" &&
    value !== null &&
    "repo" in value &&
    isIdentifier(value.repo) &&
    "ownerLeaseId" in value &&
    typeof value.ownerLeaseId === "string" &&
    /^[a-f0-9]{32}$/.test(value.ownerLeaseId) &&
    "ownerGeneration" in value &&
    typeof value.ownerGeneration === "number" &&
    Number.isSafeInteger(value.ownerGeneration) &&
    value.ownerGeneration > 0 &&
    Object.keys(value).length === 3
  );
}

export function readOwnerDuty(body: string | null | undefined) {
  if (body === null || body === undefined) return undefined;
  const duty = parseStoredJson(body);
  if (!isOwnerDuty(duty))
    throw new HubStorageError("invalid-database", "invalid stored owner duty");
  return duty;
}

export interface OwnerLeaseRenewal extends CheckedHost {
  readonly authorityGeneration: number;
  readonly ownerLeases: readonly HeldOwnerLease[];
}

interface OwnerLeaseReceipt {
  readonly ownerLeaseId: string;
  readonly ownerGeneration: number;
  readonly leaseExpiresAtMs: number;
}

type OwnerLeaseFailure =
  | "lease-lost"
  | "lease-expired"
  | "owner-ineligible"
  | "grant-stale"
  | "incarnation-fenced"
  | "quarantine-active";

type OwnerLeaseOutcome = { readonly ownerLeaseId: string } & (
  | { readonly status: "renewed"; readonly leaseExpiresAtMs: number }
  | { readonly status: OwnerLeaseFailure }
);

interface StoredOwnerLease {
  readonly generation: bigint;
  readonly lease_id: string;
  readonly host_id: string;
  readonly boot: string;
  readonly grant_rev: bigint;
  readonly expires_ms: bigint;
  readonly released_ms: bigint | null;
}

const storedOwnerLease = (tx: Queries, repository: string) =>
  first<StoredOwnerLease>(
    tx,
    sql`SELECT generation,lease_id,host_id,boot,grant_rev,expires_ms,released_ms
      FROM owner_lease WHERE p='work' AND repo=${repository}`,
  );

export function checkOwnerLease(request: OwnerLease) {
  identifier(request.repository);
  identifier(request.leaseId);
  safeInteger(request.nowMs, "owner lease time");
  safeInteger(request.expiresAtMs, "owner lease expiry");
}

/** Why this host may not own the repository at all, whoever holds it now. */
export function ownerLeaseRefusal(tx: Queries, input: OwnerLease) {
  const { nowMs, hostId, boot, grantRevision } = input;
  if (input.expiresAtMs <= nowMs) return refuse("lease-unavailable");
  if (quarantined(tx, nowMs) || !hostGrantMatches(tx, "work", input))
    return refuse("grant-unavailable");
  const enrollment = readEnrollment(tx, hostId);
  if (
    enrollment?.role !== "dispatcher" ||
    enrollment.boot !== boot ||
    enrollment.grantRevision !== grantRevision ||
    !enrollment.ownerEligible
  )
    return refuse("owner-ineligible");
  if (!enrollment.scope.repositories.includes(input.repository))
    return refuse("outside-scope");
  return undefined;
}

/** The former owner's drain, open attempts and unsettled admissions all hold
 * the repository. Releasing an attempt does not recall a signed admission. */
function formerOwnerHolds(
  tx: Queries,
  repository: string,
  prior: StoredOwnerLease,
  nowMs: number,
) {
  const endedAtMs = storedInteger(
    prior.released_ms ?? prior.expires_ms,
    "owner lease drain start",
  );
  if (nowMs - endedAtMs < OWNER_DRAIN_MS) return true;
  return (
    !!first(
      tx,
      sql`SELECT 1 FROM attempt AS a
        LEFT JOIN attempt_recovery AS r USING (p,work_id,attempt_no)
        LEFT JOIN stream_delta AS s ON s.p=r.p AND s.audience='dispatcher'
          AND s.binding=a.host_id AND json_extract(s.delta,'$.offerId')=r.offer_id
        WHERE a.p='work' AND a.host_id=${prior.host_id} AND a.boot=${prior.boot}
          AND a.terminal IS NULL
          AND COALESCE(json_extract(s.delta,'$.repo'),${repository})=${repository}
        LIMIT 1`,
    ) ||
    !!first(
      tx,
      sql`SELECT 1 FROM effect AS e INDEXED BY expiry_due
        JOIN attempt AS a USING (p,work_id,attempt_no)
        JOIN attempt_recovery AS r USING (p,work_id,attempt_no)
        JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
        WHERE e.p='work' AND e.status IN ('possibly-started','running','possibly-sent','escalated')
          AND e.consumed_ms IS NOT NULL AND a.host_id=${prior.host_id} AND a.boot=${prior.boot}
          AND json_extract(o.payload,'$.ownerDuty.repo')=${repository}
          AND json_extract(o.payload,'$.ownerDuty.ownerLeaseId')=${prior.lease_id}
          AND json_extract(o.payload,'$.ownerDuty.ownerGeneration')=${prior.generation}
        LIMIT 1`,
    )
  );
}

/** Give the lease to a host that may own the repository, under the next
 * generation, once the former owner is gone. */
export function takeOwnerLease(tx: Queries, input: OwnerLease) {
  const { repository, leaseId, hostId, boot, grantRevision, expiresAtMs } =
    input;
  const prior = storedOwnerLease(tx, repository);
  if (prior && formerOwnerHolds(tx, repository, prior, input.nowMs))
    return refuse("lease-unavailable");
  if (
    first(
      tx,
      sql`SELECT 1 FROM owner_lease WHERE p='work' AND lease_id=${leaseId}`,
    )
  )
    return refuse("lease-unavailable");
  const generation = storedInteger(
    (prior ? storedInteger(prior.generation, "owner_lease.generation", 1) : 0) +
      1,
    "next owner generation",
    1,
  );
  tx.run(sql`INSERT INTO owner_lease(p,repo,generation,lease_id,host_id,boot,grant_rev,expires_ms)
    VALUES ('work',${repository},${generation},${leaseId},${hostId},${boot},${grantRevision},${expiresAtMs})
    ON CONFLICT(p,repo) DO UPDATE SET generation=excluded.generation,lease_id=excluded.lease_id,
      host_id=excluded.host_id,boot=excluded.boot,grant_rev=excluded.grant_rev,expires_ms=excluded.expires_ms,released_ms=NULL`);
  return { ...changed, generation };
}

function decodeReceipt(value: unknown): OwnerLeaseReceipt {
  if (
    typeof value !== "object" ||
    value === null ||
    !("ownerLeaseId" in value) ||
    typeof value.ownerLeaseId !== "string" ||
    !("ownerGeneration" in value) ||
    !("leaseExpiresAtMs" in value)
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid owner lease replay receipt",
    );
  return {
    ownerLeaseId: value.ownerLeaseId,
    ownerGeneration: storedInteger(
      value.ownerGeneration,
      "replayed owner generation",
      1,
    ),
    leaseExpiresAtMs: storedInteger(
      value.leaseExpiresAtMs,
      "replayed owner lease expiry",
    ),
  };
}

/** Answer a repeated request with the lease it was granted, as long as that
 * lease stands. */
function replayOwnerLease(
  tx: Queries,
  input: KeyedOwnerLease,
  outcome: unknown,
) {
  const value = decodeReceipt(outcome);
  const lease = storedOwnerLease(tx, input.repository);
  if (
    lease?.lease_id !== value.ownerLeaseId ||
    lease.boot !== input.boot ||
    lease.released_ms !== null
  )
    return conflict("lease-expired");
  const leaseExpiresAtMs = storedInteger(
    lease.expires_ms,
    "stored owner lease expiry",
  );
  return leaseExpiresAtMs > input.nowMs
    ? { ...unchanged, value: { ...value, leaseExpiresAtMs } }
    : conflict("lease-expired");
}

/** The strict expiry for new work. The drain only delays a successor. */
function leaseDeadline(
  tx: Queries,
  input: CheckedHost & { readonly authorityGeneration?: number },
  held: HeldOwnerLease,
): number | OwnerLeaseFailure {
  const { ownerLeaseId, repo } = held;
  const { hostId, nowMs } = input;
  const lease = storedOwnerLease(tx, repo);
  if (
    lease?.lease_id !== ownerLeaseId ||
    lease.host_id !== hostId ||
    lease.generation !== BigInt(held.ownerGeneration)
  )
    return "lease-lost";
  if (lease.boot !== input.boot) return "incarnation-fenced";
  if (quarantined(tx, nowMs)) return "quarantine-active";
  const enrollment = readEnrollment(tx, hostId);
  if (!enrollment?.ownerEligible || enrollment.role !== "dispatcher")
    return "owner-ineligible";
  if (
    enrollment.status !== "active" ||
    enrollment.boot !== input.boot ||
    enrollment.grantRevision !== input.grantRevision ||
    (input.authorityGeneration !== undefined &&
      !instanceGenerationMatches(tx, input.authorityGeneration)) ||
    !hostGrantMatches(tx, "work", input) ||
    lease.grant_rev !== BigInt(input.grantRevision) ||
    !enrollment.scope.repositories.includes(repo)
  )
    return "grant-stale";
  if (lease.released_ms !== null) return "lease-lost";
  const expiresAtMs = storedInteger(lease.expires_ms, "owner lease expiry");
  return expiresAtMs <= nowMs ? "lease-expired" : expiresAtMs;
}

/** Match the request to the saved duty before looking up its repository lease.
 * Ordinary work cannot use owner authority. */
export function checkDutyLease(
  tx: Queries,
  host: CheckedHost & { readonly authorityGeneration?: number },
  duty: OwnerDuty | undefined,
  { ownerLeaseId, ownerGeneration }: OwnerProof,
) {
  if (!duty)
    return ownerLeaseId === undefined && ownerGeneration === undefined
      ? ({ ok: true, expiresAtMs: Infinity } as const)
      : refuse("outside-scope");
  if (ownerLeaseId === undefined || ownerGeneration === undefined)
    return refuse("outside-scope");
  if (
    ownerLeaseId !== duty.ownerLeaseId ||
    ownerGeneration !== duty.ownerGeneration
  )
    return refuse("lease-lost");
  const expiresAtMs = leaseDeadline(tx, host, duty);
  return typeof expiresAtMs === "number"
    ? ({ ok: true, expiresAtMs } as const)
    : refuse(expiresAtMs);
}

/** Extend one owner lease, or say why it must end. */
function renewed(
  tx: Queries,
  input: OwnerLeaseRenewal,
  held: HeldOwnerLease,
  leaseMs: number,
): OwnerLeaseOutcome {
  const { ownerLeaseId, repo } = held;
  const deadline = leaseDeadline(tx, input, held);
  if (typeof deadline !== "number") return { ownerLeaseId, status: deadline };
  const leaseExpiresAtMs = safeInteger(
    input.nowMs + leaseMs,
    "renewed owner lease expiry",
  );
  tx.run(sql`UPDATE owner_lease SET expires_ms=${leaseExpiresAtMs}
    WHERE p='work' AND repo=${repo} AND lease_id=${ownerLeaseId}`);
  return { ownerLeaseId, status: "renewed", leaseExpiresAtMs };
}

/** `leaseMs` is how long a renewed lease lasts. */
export function ownerLeaseOperations(
  mutate: RecoveryMutation,
  now: () => number,
  leaseMs: number,
  /** Renewals that wait for the writer together are one decision. */
  gathered: GatheredMutation,
) {
  return {
    /** Take the lease under the request's key: asked again with the same key,
     * the host learns which lease it was given. */
    grantOwnerLease(request: KeyedOwnerLease) {
      checkOwnerLease(request);
      const { hostId, repository, grantRevision, leaseId, expiresAtMs } =
        request;
      const identity = replayIdentity(
        hostId,
        "OP-HOST-09",
        request,
        { repo: repository, grantRevision },
        request.nowMs,
      );
      return mutate(
        "work",
        ["directory"],
        (tx, opId) => {
          const input = decidedNow(request, now);
          if (!instanceGenerationMatches(tx, input.authorityGeneration))
            return grantStale;
          if (quarantined(tx, input.nowMs)) return refuse("quarantine-active");
          const refusal = ownerLeaseRefusal(tx, input);
          if (refusal) return refusal;
          const replay = checkReplay(tx, identity, "work");
          if (replay.kind === "conflict") return conflict("key-reused");
          if (replay.kind === "prior")
            return replayOwnerLease(tx, input, replay.outcome);
          const taken = takeOwnerLease(tx, input);
          if (!taken.ok) return taken;
          const value: OwnerLeaseReceipt = {
            ownerLeaseId: leaseId,
            ownerGeneration: taken.generation,
            leaseExpiresAtMs: expiresAtMs,
          };
          saveReplay(tx, identity, "work", opId, value);
          return { ...changed, value };
        },
        { retryKey: identity.key },
      );
    },

    /** Extend each owner lease that may go on. One that may not never affects
     * another. */
    renewOwnerLeases(request: OwnerLeaseRenewal) {
      for (const {
        ownerLeaseId,
        repo,
        ownerGeneration,
      } of request.ownerLeases) {
        identifier(ownerLeaseId);
        identifier(repo);
        safeInteger(ownerGeneration, "renewed owner generation", 1);
      }
      return gathered("work", ["directory"], (tx) => {
        const input = decidedNow(request, now);
        const value = input.ownerLeases.map((held) =>
          renewed(tx, input, held, leaseMs),
        );
        const extended = value.some(({ status }) => status === "renewed");
        return { ...(extended ? changed : unchanged), value };
      });
    },
  };
}
