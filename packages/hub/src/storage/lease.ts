import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  type Queries,
  refuse,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { type CheckedHost, decidedNow, quarantined } from "./records.ts";
import {
  checkedGenerationAndGrant,
  checkReplay,
  conflict,
  grantStale,
  instanceGenerationMatches,
  type KeyedRequest,
  replayIdentity,
  saveReplay,
} from "./replay.ts";
import { blockingControls } from "./work.ts";

/** How long a granted or renewed work lease lasts without another renewal. */
export const WORK_LEASE_MS = 300_000;

export interface HeldLease {
  readonly leaseId: string;
  readonly workId: string;
  readonly attempt: number;
}

export interface LeaseRenewal extends CheckedHost {
  readonly authorityGeneration: number;
  readonly leases: readonly HeldLease[];
}

type LeaseOutcome =
  | {
      readonly leaseId: string;
      readonly status: "renewed";
      readonly leaseExpiresAtMs: number;
    }
  | {
      readonly leaseId: string;
      readonly status: "work-stopped";
      readonly stopReason: "hold" | "stop";
    }
  | {
      readonly leaseId: string;
      readonly status:
        | "lease-lost"
        | "lease-expired"
        | "grant-stale"
        | "incarnation-fenced"
        | "attempt-closed"
        | "quarantine-active";
    };

export interface LeaseRelease extends HeldLease, KeyedRequest {
  readonly hostId: string;
  readonly authorityGeneration: number;
  readonly reason: string;
  readonly nowMs: number;
}

interface LeaseReleaseReceipt {
  readonly leaseId: string;
  readonly releasedAtMs: number;
  readonly exclusivityStillHeld: boolean;
}

interface StoredLease {
  readonly host_id: string;
  readonly boot: string;
  readonly expires_ms: bigint;
  readonly terminal: string | null;
  readonly target: string;
  readonly grant_rev: bigint;
}

function storedLease(tx: Queries, { leaseId, workId, attempt }: HeldLease) {
  return first<StoredLease>(
    tx,
    sql`SELECT a.host_id,a.boot,a.expires_ms,a.terminal,w.target,r.grant_rev FROM attempt AS a
      JOIN work_order AS w ON w.p=a.p AND w.work_id=a.work_id
      JOIN attempt_recovery AS r ON r.p=a.p AND r.work_id=a.work_id AND r.attempt_no=a.attempt_no
      WHERE a.p='work' AND a.lease_id=${leaseId} AND a.work_id=${workId} AND a.attempt_no=${attempt}`,
  );
}

/** Why a lease cannot be renewed. A stop is named before anything that could
 * pass by itself, because only a person can end it. */
function unrenewable(
  tx: Queries,
  input: LeaseRenewal,
  held: HeldLease,
): LeaseOutcome | undefined {
  const { leaseId, workId } = held;
  const { hostId, boot, grantRevision, nowMs } = input;
  const lease = storedLease(tx, held);
  if (lease?.host_id !== hostId) return { leaseId, status: "lease-lost" };
  if (lease.terminal !== null) return { leaseId, status: "attempt-closed" };
  if (lease.boot !== boot) return { leaseId, status: "incarnation-fenced" };
  const controls = blockingControls(tx, workId, lease.target, nowMs);
  if (controls.length > 0)
    return {
      leaseId,
      status: "work-stopped",
      stopReason: controls.includes("stop") ? "stop" : "hold",
    };
  if (
    !checkedGenerationAndGrant(tx, input) ||
    storedInteger(lease.grant_rev, "attempt grant", 1) !== grantRevision
  )
    return { leaseId, status: "grant-stale" };
  if (quarantined(tx, nowMs)) return { leaseId, status: "quarantine-active" };
  if (storedInteger(lease.expires_ms, "lease expiry") <= nowMs)
    return { leaseId, status: "lease-expired" };
  return undefined;
}

/** Free the attempt's targets, unless an effect of it may still act on one.
 * Settling that effect is then what frees them. */
function freeTargets(tx: Queries, workId: string, attempt: number): boolean {
  const held = first(
    tx,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
      AND status IN ('possibly-started','running','possibly-sent','escalated') LIMIT 1`,
  );
  if (held) return false;
  tx.run(
    sql`DELETE FROM exclusive_target WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}`,
  );
  return true;
}

function decodeReceipt(value: unknown): LeaseReleaseReceipt {
  if (
    typeof value !== "object" ||
    value === null ||
    !("leaseId" in value) ||
    typeof value.leaseId !== "string" ||
    !("releasedAtMs" in value) ||
    !("exclusivityStillHeld" in value) ||
    typeof value.exclusivityStillHeld !== "boolean"
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid release replay receipt",
    );
  return {
    leaseId: value.leaseId,
    releasedAtMs: storedInteger(value.releasedAtMs, "replayed release time"),
    exclusivityStillHeld: value.exclusivityStillHeld,
  };
}

function checkLease({ leaseId, workId, attempt }: HeldLease) {
  identifier(leaseId);
  identifier(workId);
  safeInteger(attempt, "leased attempt", 1);
}

export function leaseOperations(mutate: RecoveryMutation, now: () => number) {
  return {
    /** Extend each lease that may go on. One that may not never affects another. */
    renewLeases(request: LeaseRenewal) {
      request.leases.forEach(checkLease);
      return mutate("work", ["directory"], (tx) => {
        const input = decidedNow(request, now);
        const leaseExpiresAtMs = safeInteger(
          input.nowMs + WORK_LEASE_MS,
          "renewed lease expiry",
        );
        const value = input.leases.map((held): LeaseOutcome => {
          const refused = unrenewable(tx, input, held);
          if (refused) return refused;
          const { leaseId } = held;
          tx.run(
            sql`UPDATE attempt SET expires_ms=${leaseExpiresAtMs} WHERE p='work' AND lease_id=${leaseId}`,
          );
          return { leaseId, status: "renewed", leaseExpiresAtMs };
        });
        const renewed = value.some(({ status }) => status === "renewed");
        return { ...(renewed ? changed : unchanged), value };
      });
    },

    /** End the host's lease. A later incarnation may end what an earlier one
     * held, so a host that lost its process can give the work back. */
    releaseLease(request: LeaseRelease) {
      checkLease(request);
      const { hostId, leaseId, workId, attempt, reason } = request;
      const identity = replayIdentity(
        hostId,
        "OP-HOST-06",
        request,
        { leaseId, workId, attempt, reason },
        safeInteger(request.nowMs, "release time"),
      );
      return mutate(
        "work",
        ["directory"],
        (tx, opId) => {
          const { nowMs, authorityGeneration } = decidedNow(request, now);
          if (!instanceGenerationMatches(tx, authorityGeneration))
            return grantStale;
          const replay = checkReplay(tx, identity, "work");
          if (replay.kind === "conflict") return conflict("key-reused");
          if (replay.kind === "prior")
            return { ...unchanged, value: decodeReceipt(replay.outcome) };
          const lease = storedLease(tx, request);
          if (lease?.host_id !== hostId) return refuse("not-found");
          if (lease.terminal === null)
            tx.run(
              sql`UPDATE attempt SET terminal=${`released:${reason}`} WHERE p='work' AND lease_id=${leaseId}`,
            );
          const value: LeaseReleaseReceipt = {
            leaseId,
            releasedAtMs: nowMs,
            exclusivityStillHeld: !freeTargets(tx, workId, attempt),
          };
          saveReplay(tx, identity, "work", opId, value);
          return { ...changed, value };
        },
        { retryKey: identity.key },
      );
    },
  };
}
