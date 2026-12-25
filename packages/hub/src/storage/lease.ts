import type { GatheredMutation } from "./gathered-decisions.ts";
import { sql } from "drizzle-orm/sql";
import { recordAttemptContact } from "./attempt-contact.ts";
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
import { roundHeld, roundOfAttempt, roundRuns } from "./drive-rounds.ts";
import { grantContinues } from "./enrollment-records.ts";
import { followupOfAttempt, issueControls } from "./followup.ts";
import { recordFollowupWait } from "./followup-waits.ts";
import { giveBackInterruptedTry, LAPSED, writeUnderWay } from "./lapse.ts";
import {
  pullRepositoryId,
  recordSourceIneligible,
  repoHoldLabels,
} from "./repo-hold-labels.ts";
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
import { combinationProblem } from "./rollout-gate.ts";
import { blockingControls } from "./work.ts";
import { keepsResult } from "./work-id.ts";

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
      readonly stopReason: "stop" | "round-over";
    }
  | {
      readonly leaseId: string;
      readonly status: "work-stopped";
      readonly stopReason: "hold";
      readonly leaseExpiresAtMs: number;
    }
  | {
      readonly leaseId: string;
      readonly status: "incarnation-fenced";
      readonly leaseExpiresAtMs: number;
    }
  | {
      readonly leaseId: string;
      readonly status:
        | "lease-lost"
        | "lease-expired"
        | "grant-stale"
        | "attempt-closed"
        | "quarantine-active";
    };

export interface LeaseRelease extends HeldLease, KeyedRequest {
  readonly hostId: string;
  readonly authorityGeneration: number;
  readonly reason: string;
  /** When the request limit that ended the attempt lets work go on. */
  readonly retryAtMs?: number;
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
  readonly proposal: string | null;
  readonly target: string;
  readonly grant_rev: bigint;
  readonly generation: bigint;
}

function storedLease(tx: Queries, { leaseId, workId, attempt }: HeldLease) {
  return first<StoredLease>(
    tx,
    sql`SELECT a.host_id,a.boot,a.expires_ms,a.terminal,a.proposal,w.target,r.grant_rev,a.generation FROM attempt AS a
      JOIN work_order AS w ON w.p=a.p AND w.work_id=a.work_id
      JOIN attempt_recovery AS r ON r.p=a.p AND r.work_id=a.work_id AND r.attempt_no=a.attempt_no
      WHERE a.p='work' AND a.lease_id=${leaseId} AND a.work_id=${workId} AND a.attempt_no=${attempt}`,
  );
}

/** Whether the grant still covers this lease, and the host's packages were tested
 * together. */
function renewalMatches(
  tx: Queries,
  input: LeaseRenewal,
  lease: StoredLease,
  recovering: boolean,
) {
  return (
    checkedGenerationAndGrant(tx, input) &&
    lease.generation === BigInt(input.authorityGeneration) &&
    (recovering
      ? grantContinues(tx, input, lease.grant_rev)
      : lease.grant_rev === BigInt(input.grantRevision)) &&
    !combinationProblem(tx, input, "continue")
  );
}

function leaseControls(
  tx: Queries,
  held: HeldLease,
  lease: StoredLease,
  nowMs: number,
) {
  const { workId, attempt } = held;
  const followup = followupOfAttempt(tx, workId, attempt);
  return [
    ...blockingControls(tx, workId, lease.target, nowMs),
    ...(followup
      ? issueControls(
          tx,
          followup,
          nowMs,
          repoHoldLabels(tx, pullRepositoryId(workId)),
        )
      : []),
  ];
}

function markLeaseReleased(
  tx: Queries,
  { workId, attempt, leaseId, reason }: LeaseRelease,
  lease: StoredLease,
  nowMs: number,
): void {
  tx.run(
    sql`UPDATE attempt SET terminal=${`released:${reason}`} WHERE p='work' AND lease_id=${leaseId}`,
  );
  if (reason === "tracker-rate-limited" || reason === "source-ineligible")
    returnPickupBudget(tx, workId, attempt, reason);
  if (
    reason === "runner-budget-exhausted" ||
    reason === "runner-tool-unavailable"
  )
    returnRunnerBudget(tx, workId, attempt, nowMs);
  // A launch the account had no budget for never ran.
  if (reason === "runner-budget-exhausted")
    returnPickupBudget(tx, workId, attempt, reason);
  if (reason === "source-ineligible" && !hasLaunchEffect(tx, workId, attempt))
    recordSourceIneligible(tx, workId, attempt, leaseId, nowMs);
  if (
    reason === "host-shutdown" &&
    workId.startsWith("issue:") &&
    lease.proposal === null &&
    !writeUnderWay(tx, workId, attempt)
  )
    giveBackInterruptedTry(tx, workId, attempt, nowMs);
}

/** Renew a lease that an earlier process held, or say why it may not. A lapsed
 * lease of an earlier process lets other work take the attempt, so it says it
 * lapsed even though the earlier incarnation is fenced. */
function predecessorRenewal(
  leaseId: string,
  lease: StoredLease,
  workId: string,
  expiresAtMs: number,
  recovering: boolean,
  nowMs: number,
): LeaseOutcome | undefined {
  if (!recovering || (keepsResult(workId) && lease.proposal !== null))
    return undefined;
  return expiresAtMs > nowMs
    ? { leaseId, status: "incarnation-fenced", leaseExpiresAtMs: expiresAtMs }
    : { leaseId, status: "lease-expired" };
}

/** Why a lease stops instead of renewing, if it does. */
function stoppedRenewal(
  tx: Queries,
  held: HeldLease,
  controls: readonly string[],
  round: ReturnType<typeof roundOfAttempt>,
): "stop" | "round-over" | undefined {
  if (controls.includes("stop")) return "stop";
  return round &&
    !roundRuns(tx, { workId: held.workId, attempt: held.attempt, round })
    ? "round-over"
    : undefined;
}

/** What a lease that was renewed says about the work. */
function renewedOutcome(
  tx: Queries,
  workId: string,
  nowMs: number,
  leaseId: string,
  controls: readonly string[],
  round: ReturnType<typeof roundOfAttempt>,
  leaseExpiresAtMs: number,
): LeaseOutcome {
  return controls.includes("hold") || (round && roundHeld(tx, workId, nowMs))
    ? { leaseId, status: "work-stopped", stopReason: "hold", leaseExpiresAtMs }
    : { leaseId, status: "renewed", leaseExpiresAtMs };
}

/** Extend a lease, or say why it must end. A stop is named before anything that
 * could pass by itself, because only a person can end it. So does a repair
 * round that has nothing left to repair, or whose branch moved on. A hold keeps the
 * lease: the attempt waits, and goes on when the hold is released. A follow-up
 * obeys what is aimed at the issue it settles as well. */
function renewed(
  tx: Queries,
  input: LeaseRenewal,
  held: HeldLease,
): LeaseOutcome {
  const { leaseId, workId } = held;
  const { nowMs } = input;
  const lease = storedLease(tx, held);
  if (lease?.host_id !== input.hostId) return { leaseId, status: "lease-lost" };
  if (lease.terminal !== null) return { leaseId, status: "attempt-closed" };
  const recovering = lease.boot !== input.boot;
  const expiresAtMs = storedInteger(lease.expires_ms, "lease expiry");
  const predecessor = predecessorRenewal(
    leaseId,
    lease,
    workId,
    expiresAtMs,
    recovering,
    nowMs,
  );
  if (predecessor) return predecessor;
  const controls = leaseControls(tx, held, lease, nowMs);
  const round = roundOfAttempt(tx, workId, held.attempt);
  const stopped = stoppedRenewal(tx, held, controls, round);
  if (stopped) return { leaseId, status: "work-stopped", stopReason: stopped };
  if (!renewalMatches(tx, input, lease, recovering))
    return { leaseId, status: "grant-stale" };
  if (quarantined(tx, nowMs)) return { leaseId, status: "quarantine-active" };
  // A worker whose lease ran out may still run. A proposal has none any more,
  // and waits for its owner however long this Hub was away.
  if (expiresAtMs <= nowMs && (lease.proposal === null || recovering))
    return { leaseId, status: "lease-expired" };
  const leaseExpiresAtMs = safeInteger(
    nowMs + WORK_LEASE_MS,
    "renewed lease expiry",
  );
  // A successor can wait on controls and report observations. It takes over
  // writing only when the Hub admits a write of the recorded result.
  tx.run(
    sql`UPDATE attempt SET expires_ms=${leaseExpiresAtMs} WHERE p='work' AND lease_id=${leaseId}`,
  );
  recordAttemptContact(tx, workId, held.attempt, nowMs);
  return renewedOutcome(
    tx,
    workId,
    nowMs,
    leaseId,
    controls,
    round,
    leaseExpiresAtMs,
  );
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

/** Whether a launch of this attempt was admitted. A launch that was abandoned
 * was never admitted. */
function hasLaunchEffect(
  tx: Queries,
  workId: string,
  attempt: number,
): boolean {
  return !!first(
    tx,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId}
      AND attempt_no=${attempt} AND effect_kind='launch' AND status<>'abandoned' LIMIT 1`,
  );
}

/** A host reporting an account or startup refusal can return the try of its own pickup
 * once. An unsettled launch still holds its targets until it is reconciled. */
function returnRunnerBudget(
  tx: Queries,
  workId: string,
  attempt: number,
  nowMs: number,
) {
  tx.run(sql`UPDATE work_order SET remaining=remaining+1,next_due=${nowMs}
    WHERE p='work' AND work_id=${workId}
    AND EXISTS (SELECT 1 FROM attempt
      WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt} AND proposal IS NULL)
    AND EXISTS (SELECT 1 FROM effect
      WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
        AND effect_kind='launch' AND status IN ('running','settled')
        AND json_extract(target_body,'$.workflow')='pickup')`);
}

/** How often in a row a pickup may end as `source-ineligible` without costing
 * an attempt. A reason that stays would else offer the issue without end. */
const FREE_ENDS = 3;

/** Whether this end is one too many of its kind. */
const endsTooOften = (tx: Queries, workId: string) =>
  tx
    .all<{ terminal: string | null }>(
      sql`SELECT terminal FROM attempt WHERE p='work' AND work_id=${workId}
        ORDER BY attempt_no DESC LIMIT ${FREE_ENDS}`,
    )
    .filter(({ terminal }) => terminal === "released:source-ineligible")
    .length === FREE_ENDS;

/** Restore the pickup budget only before any launch could have run. A launch
 * that was abandoned was never admitted. */
function returnPickupBudget(
  tx: Queries,
  workId: string,
  attempt: number,
  reason: string,
) {
  if (
    !workId.startsWith("issue:") ||
    hasLaunchEffect(tx, workId, attempt) ||
    (reason === "source-ineligible" && endsTooOften(tx, workId))
  )
    return;
  tx.run(sql`UPDATE work_order SET remaining=1
    WHERE p='work' AND work_id=${workId} AND remaining=0`);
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

export function leaseOperations(
  mutate: RecoveryMutation,
  now: () => number,
  /** Renewals that wait for the writer together are one decision. */
  gathered: GatheredMutation,
) {
  return {
    /** Extend each lease that may go on. One that may not never affects another. */
    renewLeases(request: LeaseRenewal) {
      request.leases.forEach(checkLease);
      return gathered("work", ["directory"], (tx) => {
        const input = decidedNow(request, now);
        const value = input.leases.map((held) => renewed(tx, input, held));
        const extended = value.some(
          (outcome) =>
            outcome.status === "renewed" ||
            (outcome.status === "work-stopped" &&
              outcome.stopReason === "hold"),
        );
        return { ...(extended ? changed : unchanged), value };
      });
    },

    /** End the host's lease. A later incarnation may end what an earlier one
     * held, so a host that lost its process can give the work back. */
    releaseLease(request: LeaseRelease) {
      checkLease(request);
      const { hostId, leaseId, workId, attempt, reason, retryAtMs } = request;
      const identity = replayIdentity(
        hostId,
        "OP-HOST-06",
        request,
        {
          leaseId,
          workId,
          attempt,
          reason,
          ...(retryAtMs === undefined ? {} : { retryAtMs }),
        },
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
            markLeaseReleased(tx, request, lease, nowMs);
          // Another host waits as well when the lease lapsed before this came.
          // An attempt that ended otherwise keeps its end and its try.
          const hasLapsed = lease.terminal === LAPSED;
          if (
            (lease.terminal === null || hasLapsed) &&
            reason === "tracker-rate-limited" &&
            retryAtMs !== undefined &&
            followupOfAttempt(tx, workId, attempt)
          )
            recordFollowupWait(
              tx,
              workId,
              attempt,
              retryAtMs,
              nowMs,
              hasLapsed,
            );
          recordAttemptContact(tx, workId, attempt, nowMs);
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
