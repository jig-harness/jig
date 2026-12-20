// Scope: Hub rollout batch reservations, single-use Hub-signed switch
// permissions, offline pin-change fencing, inventory upserts, and planned
// Hub writer handover checkpoints in the directory recovery-log partition.
import type { KeyObject } from "node:crypto";
import {
  digestCanonical,
  type InstallationInventory,
  isManifestRevoked,
  isTransitionRevoked,
} from "@jig/protocol/rolling-upgrade";
import {
  signSwitchPermission,
  type SwitchPermissionBody,
} from "@jig/protocol/rolling-upgrade-host";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  type Queries,
  readQuery,
  refuse,
  unchanged,
} from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  activeRevocationBodies,
  appendRolloutAudit,
  ensureRolloutStateRow,
  readRolloutApprovals,
  readRolloutInventory,
  readRolloutReservations,
  readRolloutRevocations,
  readRolloutState,
  readRolloutTransition,
  readSwitchPermission,
} from "./rollout-reads.ts";
import type {
  StoredInstallationInventory,
  StoredRolloutApproval,
  StoredRolloutReservation,
} from "./rollout-types.ts";

/** Default freshness window before a host is treated as unreachable for capacity. */
export const DEFAULT_UNREACHABLE_MS = 180_000;
/** Default bounded lifetime of a single-use switch permission. */
const DEFAULT_SWITCH_PERMISSION_MS = 120_000;
/** Default reservation lifetime before an unacknowledged batch must reconcile. */
const DEFAULT_RESERVATION_MS = 900_000;

function isHostUnavailable(
  inv: StoredInstallationInventory,
  nowMs: number,
  unreachableAfterMs: number,
  heldHosts: ReadonlySet<string>,
): boolean {
  if (
    inv.status === "unreachable" ||
    inv.status === "draining" ||
    inv.status === "fenced" ||
    inv.status === "revoked"
  ) {
    return true;
  }
  if (nowMs - inv.lastContactAtMs > unreachableAfterMs) return true;
  return heldHosts.has(inv.installationId);
}

function matchingApprovalFor(
  approvals: readonly StoredRolloutApproval[],
  transitionId: string,
  hostIds: readonly string[],
  scopes: readonly string[],
  nowMs: number,
): StoredRolloutApproval | undefined {
  return approvals.find((approval) => {
    if (approval.transitionId !== transitionId) return false;
    if (approval.revokedAtMs !== null) return false;
    if (nowMs >= approval.expiresAtMs) return false;
    if (approval.windowStartMs !== null && nowMs < approval.windowStartMs)
      return false;
    if (approval.windowEndMs !== null && nowMs > approval.windowEndMs)
      return false;
    if (
      approval.installations.length > 0 &&
      !hostIds.every((id) => approval.installations.includes(id))
    ) {
      return false;
    }
    if (
      approval.scopes.length > 0 &&
      !scopes.every((scope) => approval.scopes.includes(scope))
    ) {
      return false;
    }
    return true;
  });
}

export function activeHeldHosts(
  reservations: readonly StoredRolloutReservation[],
): Set<string> {
  const held = new Set<string>();
  for (const res of reservations) {
    if (res.status !== "active" && res.status !== "fenced") continue;
    for (const host of res.hosts) {
      if (
        host.status === "reserved" ||
        host.status === "permission-issued" ||
        host.status === "fenced"
      ) {
        held.add(host.hostId);
      }
    }
  }
  return held;
}

function checkSingleScopeCapacity(
  scope: string,
  inScope: readonly StoredInstallationInventory[],
  targetSet: ReadonlySet<string>,
  heldHosts: ReadonlySet<string>,
  approval: StoredRolloutApproval,
  nowMs: number,
  unreachableAfterMs: number,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  let unavailableAfter = 0;
  let servingAfter = 0;
  for (const host of inScope) {
    const unavailable =
      targetSet.has(host.installationId) ||
      isHostUnavailable(host, nowMs, unreachableAfterMs, heldHosts);
    if (unavailable) unavailableAfter += 1;
    else servingAfter += 1;
  }
  if (unavailableAfter > approval.maxUnavailable) {
    return {
      ok: false,
      reason: `Scope ${scope} would have ${unavailableAfter} unavailable hosts (limit ${approval.maxUnavailable}).`,
    };
  }
  if (servingAfter < 1 && !(inScope.length === 1 && approval.announcedPause)) {
    return {
      ok: false,
      reason: `Scope ${scope} must retain at least one eligible serving host (or announce a single-host pause).`,
    };
  }
  return { ok: true };
}

/** Checks capacity across every affected scope, counting unreachable, draining,
 * fenced, and already-reserved hosts as unavailable. Keeps at least one serving
 * host per scope unless single-host scope has an announced pause. */
function checkScopeCapacity(
  inventory: readonly StoredInstallationInventory[],
  targetHostIds: readonly string[],
  affectedScopes: readonly string[],
  heldHosts: ReadonlySet<string>,
  approval: StoredRolloutApproval,
  nowMs: number,
  unreachableAfterMs: number,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const targetSet = new Set(targetHostIds);
  const dispatchers = inventory.filter(
    (entry) => entry.role === "dispatcher" || entry.role === "integration",
  );
  for (const scope of affectedScopes) {
    const inScope = dispatchers.filter((entry) =>
      entry.inventory.scopes.includes(scope),
    );
    if (inScope.length === 0) continue;
    const result = checkSingleScopeCapacity(
      scope,
      inScope,
      targetSet,
      heldHosts,
      approval,
      nowMs,
      unreachableAfterMs,
    );
    if (!result.ok) return result;
  }
  return { ok: true };
}

function loadActiveRollingTransition(
  tx: Queries,
  transitionId: string,
  nowMs: number,
  requireRolling: boolean,
) {
  const record = readRolloutTransition(tx, transitionId);
  if (!record) return refuse("not-found");
  const transition = record.signed.transition;
  if (requireRolling && transition.kind !== "rolling") {
    return refuse("incompatible-change");
  }
  if (nowMs >= transition.expiresAtMs) return refuse("expired-transition");
  const revocations = activeRevocationBodies(tx, nowMs);
  if (
    isTransitionRevoked(transition.transitionId, revocations, nowMs) ||
    isManifestRevoked(transition.targetManifestDigest, revocations, nowMs)
  ) {
    return refuse("revoked-artifact");
  }
  return { ok: true as const, transition };
}

function resolveBatchHostsAndScopes(
  inventory: readonly StoredInstallationInventory[],
  hostIds: readonly string[],
  heldHosts: ReadonlySet<string>,
) {
  if (hostIds.length === 0) return refuse("invalid-request");
  const byId = new Map(inventory.map((row) => [row.installationId, row]));
  const affectedScopes = new Set<string>();
  for (const hostId of hostIds) {
    const inv = byId.get(hostId);
    if (!inv) return refuse("unknown-target");
    if (
      inv.status === "fenced" ||
      inv.status === "revoked" ||
      heldHosts.has(hostId)
    ) {
      return refuse("host-conflict");
    }
    for (const scope of inv.inventory.scopes) affectedScopes.add(scope);
  }
  return { ok: true as const, byId, scopes: [...affectedScopes].sort() };
}

function pickStepDigests(stepState: {
  readonly hub: string;
  readonly app: string;
  readonly dispatcher: string;
  readonly harness: string;
  readonly front: string;
  readonly integration: string;
  readonly plugin: string;
}): Record<string, string> {
  const out: Record<string, string> = {
    hub: stepState.hub,
    app: stepState.app,
    dispatcher: stepState.dispatcher,
    harness: stepState.harness,
  };
  if (stepState.front !== "absent-optional") out.front = stepState.front;
  if (stepState.integration !== "absent-optional")
    out.integration = stepState.integration;
  if (stepState.plugin !== "absent-optional") out.plugin = stepState.plugin;
  return out;
}

const OUTCOME_STATUS_MAP = {
  switched: { perm: "consumed", hostRes: "settled", host: "active" },
  failed: { perm: "fenced", hostRes: "fenced", host: "fenced" },
  aborted: { perm: "aborted", hostRes: "aborted", host: "active" },
  "reconciled-unchanged": {
    perm: "aborted",
    hostRes: "aborted",
    host: "active",
  },
} as const;

function validateHandoverTransition(
  tx: Queries,
  input: {
    readonly transitionId?: string;
    readonly fromStep?: string;
    readonly toStep?: string;
  },
  nowMs: number,
) {
  if (!input.transitionId) return { ok: true as const };
  const loaded = loadActiveRollingTransition(
    tx,
    input.transitionId,
    nowMs,
    false,
  );
  if (!loaded.ok) return loaded;
  if (input.fromStep && input.toStep) {
    const edge = loaded.transition.allowedSteps.find(
      (e) => e.fromStep === input.fromStep && e.toStep === input.toStep,
    );
    if (!edge?.dualDirectionReadable) return refuse("unlisted-combination");
  }
  return { ok: true as const };
}

export function rolloutBatchOperations(
  readDb: Queries,
  mutate: RecoveryMutation,
  clock: () => number,
) {
  return {
    /** Atomically compares expected rollout generation, step, and verified inventory,
     * checks capacity across every affected scope (counting unreachable/draining/fenced/reserved
     * hosts as unavailable), and reserves the whole batch in one transaction. */
    reserveRolloutBatch(input: {
      readonly expectedRolloutGeneration: number;
      readonly transitionId: string;
      readonly fromStep: string;
      readonly toStep: string;
      readonly hostIds: readonly string[];
      readonly actor: string;
      readonly reservationMs?: number;
      readonly unreachableAfterMs?: number;
    }) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const state = ensureRolloutStateRow(tx);
        const stoppedStates = new Set([
          "paused",
          "halted",
          "outage-scheduled",
          "blocked",
        ]);
        if (stoppedStates.has(state.state)) return refuse("work-stopped");
        if (state.rolloutGeneration !== input.expectedRolloutGeneration) {
          return refuse("stale-generation");
        }
        const loaded = loadActiveRollingTransition(
          tx,
          input.transitionId,
          nowMs,
          true,
        );
        if (!loaded.ok) return loaded;
        const { transition } = loaded;
        const edge = transition.allowedSteps.find(
          (candidate) =>
            candidate.fromStep === input.fromStep &&
            candidate.toStep === input.toStep,
        );
        if (!edge) return refuse("unlisted-combination");

        const inventory = readRolloutInventory(tx);
        const heldHosts = activeHeldHosts(readRolloutReservations(tx));
        const resolved = resolveBatchHostsAndScopes(
          inventory,
          input.hostIds,
          heldHosts,
        );
        if (!resolved.ok) return resolved;
        const { byId, scopes } = resolved;

        const approval = matchingApprovalFor(
          readRolloutApprovals(tx),
          input.transitionId,
          input.hostIds,
          scopes,
          nowMs,
        );
        if (!approval) return refuse("outside-scope");
        const cap = checkScopeCapacity(
          inventory,
          input.hostIds,
          scopes,
          heldHosts,
          approval,
          nowMs,
          input.unreachableAfterMs ?? DEFAULT_UNREACHABLE_MS,
        );
        if (!cap.ok) return refuse("budget-exhausted");

        const nextGeneration = state.rolloutGeneration + 1;
        const reservationId = `res-${nextGeneration}-${crypto.randomUUID().slice(0, 12)}`;
        const expiresAtMs = Math.min(
          transition.expiresAtMs,
          nowMs + (input.reservationMs ?? DEFAULT_RESERVATION_MS),
        );
        const permittedStates = [input.fromStep, input.toStep];

        tx.run(
          sql`INSERT INTO rollout_reservation(
              p,reservation_id,rollout_generation,transition_id,from_step,to_step,
              scopes_json,permitted_states_json,status,created_by,created_at_ms,expires_at_ms,settled_at_ms
            ) VALUES (
              'directory',${reservationId},${nextGeneration},${input.transitionId},
              ${input.fromStep},${input.toStep},${canonicalJson(scopes)},
              ${canonicalJson(permittedStates)},'active',${input.actor},${nowMs},${expiresAtMs},NULL
            )`,
        );
        for (const hostId of input.hostIds) {
          const inv = byId.get(hostId) as StoredInstallationInventory;
          tx.run(
            sql`INSERT INTO rollout_host_reservation(
                p,reservation_id,host_id,from_step,to_step,scopes_json,status,permission_id,updated_at_ms
              ) VALUES (
                'directory',${reservationId},${hostId},${input.fromStep},${input.toStep},
                ${canonicalJson(inv.inventory.scopes)},'reserved',NULL,${nowMs}
              )`,
          );
        }
        tx.run(
          sql`UPDATE rollout_state
            SET rollout_generation=${nextGeneration}, active_transition_id=${input.transitionId},
                current_step=${input.fromStep}, target_step=${input.toStep},
                state='active', owner=${input.actor}
            WHERE p='directory' AND singleton=1`,
        );
        appendRolloutAudit(tx, {
          action: "rollout.reserve",
          actor: input.actor,
          scope: scopes.join(",") || "fleet",
          evidence: {
            reservationId,
            rolloutGeneration: nextGeneration,
            transitionId: input.transitionId,
            fromStep: input.fromStep,
            toStep: input.toStep,
            hostIds: input.hostIds,
          },
          recordedAtMs: nowMs,
          result: "reserved",
        });
        return {
          ...changed,
          reservationId,
          rolloutGeneration: nextGeneration,
          expiresAtMs,
          hostIds: [...input.hostIds],
        };
      });
    },

    /** Issues one bounded, single-use Hub-signed switch permission with CAS against
     * the active reservation, rollout generation, and current serving capacity. */
    acquireSwitchPermission(input: {
      readonly instanceId: string;
      readonly reservationId: string;
      readonly hostId: string;
      readonly incarnation: string;
      readonly expectedRolloutGeneration: number;
      readonly expectedLocalPinDigest: string;
      readonly hubSigningKey: KeyObject | string;
      readonly permissionLifetimeMs?: number;
      readonly unreachableAfterMs?: number;
    }) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const state = ensureRolloutStateRow(tx);
        if (state.state !== "active") return refuse("work-stopped");
        if (state.rolloutGeneration !== input.expectedRolloutGeneration) {
          return refuse("stale-generation");
        }
        const reservations = readRolloutReservations(tx);
        const reservation = reservations.find(
          (r) => r.reservationId === input.reservationId,
        );
        if (
          reservation?.status !== "active" ||
          nowMs >= reservation.expiresAtMs
        )
          return refuse("reservation-expired");
        const hostEntry = reservation.hosts.find(
          (h) => h.hostId === input.hostId,
        );
        if (!hostEntry) return refuse("outside-scope");
        if (hostEntry.status !== "reserved") return refuse("already-consumed");

        const loaded = loadActiveRollingTransition(
          tx,
          reservation.transitionId,
          nowMs,
          false,
        );
        if (!loaded.ok) return loaded;
        const { transition } = loaded;

        const heldExcludingSelf = activeHeldHosts(reservations);
        heldExcludingSelf.delete(input.hostId);
        const approval = matchingApprovalFor(
          readRolloutApprovals(tx),
          reservation.transitionId,
          [input.hostId],
          hostEntry.scopes,
          nowMs,
        );
        if (!approval) return refuse("outside-scope");
        const cap = checkScopeCapacity(
          readRolloutInventory(tx),
          [input.hostId],
          hostEntry.scopes,
          heldExcludingSelf,
          approval,
          nowMs,
          input.unreachableAfterMs ?? DEFAULT_UNREACHABLE_MS,
        );
        if (!cap.ok) return refuse("budget-exhausted");

        const fromStepState = transition.steps.find(
          (s) => s.step === hostEntry.fromStep,
        );
        const toStepState = transition.steps.find(
          (s) => s.step === hostEntry.toStep,
        );
        const edge = transition.allowedSteps.find(
          (e) =>
            e.fromStep === hostEntry.fromStep && e.toStep === hostEntry.toStep,
        );
        if (!fromStepState || !toStepState || !edge) {
          return refuse("unlisted-combination");
        }

        const permissionId = `swp-${state.rolloutGeneration}-${crypto.randomUUID().slice(0, 12)}`;
        const expiresAtMs = Math.min(
          reservation.expiresAtMs,
          nowMs + (input.permissionLifetimeMs ?? DEFAULT_SWITCH_PERMISSION_MS),
        );
        const body: SwitchPermissionBody = {
          permissionId,
          reservationId: reservation.reservationId,
          instanceId: input.instanceId,
          hostId: input.hostId,
          incarnation: input.incarnation,
          rolloutGeneration: state.rolloutGeneration,
          transitionId: reservation.transitionId,
          fromStep: hostEntry.fromStep,
          toStep: hostEntry.toStep,
          targetManifestDigest: transition.targetManifestDigest,
          selectedDigests: pickStepDigests(toStepState),
          retainedPredecessorDigests: pickStepDigests(fromStepState),
          expectedLocalPinDigest: input.expectedLocalPinDigest,
          issuedAtMs: nowMs,
          expiresAtMs,
          requiresDrain: edge.requiresDrain,
        };
        const signed = signSwitchPermission(body, input.hubSigningKey);

        tx.run(
          sql`INSERT INTO rollout_switch_permission(
              p,permission_id,reservation_id,host_id,incarnation,rollout_generation,
              transition_id,from_step,to_step,permission_json,status,issued_at_ms,expires_at_ms,settled_at_ms
            ) VALUES (
              'directory',${permissionId},${reservation.reservationId},${input.hostId},
              ${input.incarnation},${state.rolloutGeneration},${reservation.transitionId},
              ${hostEntry.fromStep},${hostEntry.toStep},${canonicalJson(signed)},
              'issued',${nowMs},${expiresAtMs},NULL
            )`,
        );
        tx.run(
          sql`UPDATE rollout_host_reservation
            SET status='permission-issued', permission_id=${permissionId}, updated_at_ms=${nowMs}
            WHERE p='directory' AND reservation_id=${reservation.reservationId} AND host_id=${input.hostId}`,
        );
        appendRolloutAudit(tx, {
          action: "rollout.switch-permission",
          actor: input.hostId,
          scope: hostEntry.scopes.join(",") || "host",
          evidence: {
            permissionId,
            reservationId: reservation.reservationId,
            rolloutGeneration: state.rolloutGeneration,
            fromStep: hostEntry.fromStep,
            toStep: hostEntry.toStep,
          },
          recordedAtMs: nowMs,
          result: "issued",
        });
        return {
          ...changed,
          permission: signed,
          rolloutGeneration: state.rolloutGeneration,
        };
      });
    },

    /** Settles a switch permission only after actual outcome and readiness are verified. */
    settleSwitchOutcome(input: {
      readonly permissionId: string;
      readonly hostId: string;
      readonly outcome:
        | "switched"
        | "aborted"
        | "reconciled-unchanged"
        | "failed";
      readonly activeManifestDigest: string;
      readonly ready: boolean;
      readonly reason?: string;
    }) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const perm = readSwitchPermission(tx, input.permissionId);
        if (!perm || perm.hostId !== input.hostId) return refuse("not-found");
        if (perm.status === "consumed" || perm.status === "aborted") {
          return {
            ...unchanged,
            settled: true,
            rolloutGeneration: readRolloutState(tx).rolloutGeneration,
            hostStatus: "active" as const,
          };
        }
        if (input.outcome === "switched" && !input.ready) {
          return refuse("authority-unverified");
        }
        const mapped = OUTCOME_STATUS_MAP[input.outcome];

        tx.run(
          sql`UPDATE rollout_switch_permission
            SET status=${mapped.perm}, settled_at_ms=${nowMs}
            WHERE p='directory' AND permission_id=${perm.permissionId}`,
        );
        tx.run(
          sql`UPDATE rollout_host_reservation
            SET status=${mapped.hostRes}, updated_at_ms=${nowMs}
            WHERE p='directory' AND reservation_id=${perm.reservationId} AND host_id=${input.hostId}`,
        );
        if (input.outcome === "switched") {
          tx.run(
            sql`UPDATE rollout_inventory
              SET status='active', active_manifest_digest=${input.activeManifestDigest},
                  current_step=${perm.toStep}, updated_at_ms=${nowMs}, last_contact_at_ms=${nowMs}
              WHERE p='directory' AND installation_id=${input.hostId}`,
          );
        } else if (input.outcome === "failed") {
          tx.run(
            sql`UPDATE rollout_inventory
              SET status='fenced', updated_at_ms=${nowMs}
              WHERE p='directory' AND installation_id=${input.hostId}`,
          );
        }

        const remaining = first<{ count: bigint }>(
          tx,
          sql`SELECT count(*) AS count FROM rollout_host_reservation
            WHERE p='directory' AND reservation_id=${perm.reservationId}
              AND status IN ('reserved','permission-issued','fenced')`,
        );
        const batchComplete = Number(remaining?.count ?? 0) === 0;
        if (batchComplete) {
          tx.run(
            sql`UPDATE rollout_reservation SET status='settled', settled_at_ms=${nowMs}
              WHERE p='directory' AND reservation_id=${perm.reservationId}`,
          );
          if (input.outcome === "switched") {
            tx.run(
              sql`UPDATE rollout_state SET current_step=${perm.toStep}
                WHERE p='directory' AND singleton=1`,
            );
          }
        }
        const state = readRolloutState(tx);
        appendRolloutAudit(tx, {
          action: "rollout.switch-outcome",
          actor: input.hostId,
          scope: input.hostId,
          evidence: {
            permissionId: perm.permissionId,
            reservationId: perm.reservationId,
            outcome: input.outcome,
            activeManifestDigest: input.activeManifestDigest,
            ready: input.ready,
            ...(input.reason ? { reason: input.reason } : {}),
          },
          recordedAtMs: nowMs,
          result: mapped.hostRes,
        });
        return {
          ...changed,
          settled: mapped.hostRes !== "fenced",
          rolloutGeneration: state.rolloutGeneration,
          hostStatus: mapped.host,
        };
      });
    },

    /** Fences a host that may have switched its pin and lost the reply offline:
     * keeps its portion of the reservation held and charged against unavailable
     * capacity until reconciliation or explicit operator settlement, while
     * leaving unaffected scopes free to reserve independently. */
    fenceOfflineSwitchHost(input: {
      readonly reservationId: string;
      readonly hostId: string;
      readonly actor: string;
      readonly reason: string;
    }) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const reservations = readRolloutReservations(tx);
        const reservation = reservations.find(
          (r) => r.reservationId === input.reservationId,
        );
        const hostEntry = reservation?.hosts.find(
          (h) => h.hostId === input.hostId,
        );
        if (!reservation || !hostEntry) return refuse("not-found");
        tx.run(
          sql`UPDATE rollout_host_reservation
            SET status='fenced', updated_at_ms=${nowMs}
            WHERE p='directory' AND reservation_id=${input.reservationId} AND host_id=${input.hostId}`,
        );
        if (hostEntry.permissionId) {
          tx.run(
            sql`UPDATE rollout_switch_permission
              SET status='fenced'
              WHERE p='directory' AND permission_id=${hostEntry.permissionId} AND status='issued'`,
          );
        }
        tx.run(
          sql`UPDATE rollout_reservation
            SET status='fenced'
            WHERE p='directory' AND reservation_id=${input.reservationId}`,
        );
        tx.run(
          sql`UPDATE rollout_inventory
            SET status='fenced', updated_at_ms=${nowMs}
            WHERE p='directory' AND installation_id=${input.hostId}`,
        );
        appendRolloutAudit(tx, {
          action: "rollout.fence-offline-host",
          actor: input.actor,
          scope: hostEntry.scopes.join(",") || input.hostId,
          evidence: {
            reservationId: input.reservationId,
            hostId: input.hostId,
            reason: input.reason,
          },
          recordedAtMs: nowMs,
          result: "fenced-reservation-held",
        });
        return {
          ...changed,
          hostId: input.hostId,
          reservationId: input.reservationId,
        };
      });
    },

    /** Reconciles a fenced host's held reservation after verified reconnection
     * or explicit settlement by a new transition. */
    reconcileFencedHost(input: {
      readonly hostId: string;
      readonly activeManifestDigest: string;
      readonly verifiedStep: string;
      readonly actor: string;
      readonly viaTransitionId?: string;
    }) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const fencedRows = tx.all<{
          reservation_id: string;
          permission_id: string | null;
        }>(
          sql`SELECT reservation_id, permission_id FROM rollout_host_reservation
            WHERE p='directory' AND host_id=${input.hostId} AND status='fenced'`,
        );
        if (fencedRows.length === 0) return { ...unchanged, reconciled: 0 };
        for (const row of fencedRows) {
          tx.run(
            sql`UPDATE rollout_host_reservation
              SET status='settled', updated_at_ms=${nowMs}
              WHERE p='directory' AND reservation_id=${row.reservation_id} AND host_id=${input.hostId}`,
          );
          if (row.permission_id) {
            tx.run(
              sql`UPDATE rollout_switch_permission
                SET status='consumed', settled_at_ms=${nowMs}
                WHERE p='directory' AND permission_id=${row.permission_id}`,
            );
          }
          const remaining = first<{ count: bigint }>(
            tx,
            sql`SELECT count(*) AS count FROM rollout_host_reservation
              WHERE p='directory' AND reservation_id=${row.reservation_id}
                AND status IN ('reserved','permission-issued','fenced')`,
          );
          if (Number(remaining?.count ?? 0) === 0) {
            tx.run(
              sql`UPDATE rollout_reservation SET status='settled', settled_at_ms=${nowMs}
                WHERE p='directory' AND reservation_id=${row.reservation_id}`,
            );
          }
        }
        tx.run(
          sql`UPDATE rollout_inventory
            SET status='active', active_manifest_digest=${input.activeManifestDigest},
                current_step=${input.verifiedStep}, updated_at_ms=${nowMs}, last_contact_at_ms=${nowMs}
            WHERE p='directory' AND installation_id=${input.hostId}`,
        );
        appendRolloutAudit(tx, {
          action: "rollout.reconcile-fenced-host",
          actor: input.actor,
          scope: input.hostId,
          evidence: {
            hostId: input.hostId,
            activeManifestDigest: input.activeManifestDigest,
            verifiedStep: input.verifiedStep,
            ...(input.viaTransitionId
              ? { viaTransitionId: input.viaTransitionId }
              : {}),
            reconciledCount: fencedRows.length,
          },
          recordedAtMs: nowMs,
          result: "reconciled",
        });
        return { ...changed, reconciled: fencedRows.length };
      });
    },

    /** Records or updates package identity inventory for the Hub or any host installation. */
    upsertRolloutInventory(inventory: InstallationInventory) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const existing = first<{ status: string; inventory_json: string }>(
          tx,
          sql`SELECT status, inventory_json FROM rollout_inventory
            WHERE p='directory' AND installation_id=${inventory.installationId}`,
        );
        let existingOwner: string | undefined;
        if (existing && inventory.ownerPrincipalId === undefined) {
          const parsed = parseStoredJson(existing.inventory_json);
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            "ownerPrincipalId" in parsed &&
            typeof parsed.ownerPrincipalId === "string"
          ) {
            existingOwner = parsed.ownerPrincipalId;
          }
        }
        const effectiveStatus =
          existing?.status === "fenced" && inventory.status !== "revoked"
            ? "fenced"
            : inventory.status;
        const stored: InstallationInventory = {
          ...inventory,
          ...(existingOwner !== undefined
            ? { ownerPrincipalId: existingOwner }
            : {}),
          status: effectiveStatus,
        };
        tx.run(
          sql`INSERT INTO rollout_inventory(
              p,installation_id,role,platform,status,inventory_json,
              active_manifest_digest,staged_manifest_digest,current_step,
              rollout_generation,outstanding_jobs,draining_jobs,
              revocation_checked_at_ms,last_contact_at_ms,updated_at_ms
            ) VALUES (
              'directory',${stored.installationId},${stored.role},${stored.platform},
              ${stored.status},${canonicalJson(stored)},
              ${stored.activeManifestDigest ?? null},${stored.stagedManifestDigest ?? null},
              ${stored.currentStep ?? null},${stored.rolloutGeneration ?? 0},
              ${stored.outstandingJobs},${stored.drainingJobs},
              ${stored.revocationCheckedAtMs ?? null},${stored.lastContactAtMs},${nowMs}
            )
            ON CONFLICT(p,installation_id) DO UPDATE SET
              role=excluded.role,
              platform=excluded.platform,
              status=excluded.status,
              inventory_json=excluded.inventory_json,
              active_manifest_digest=excluded.active_manifest_digest,
              staged_manifest_digest=excluded.staged_manifest_digest,
              current_step=excluded.current_step,
              rollout_generation=excluded.rollout_generation,
              outstanding_jobs=excluded.outstanding_jobs,
              draining_jobs=excluded.draining_jobs,
              revocation_checked_at_ms=excluded.revocation_checked_at_ms,
              last_contact_at_ms=excluded.last_contact_at_ms,
              updated_at_ms=excluded.updated_at_ms`,
        );
        return {
          ...changed,
          installationId: stored.installationId,
          status: effectiveStatus,
        };
      });
    },

    /** Records a planned Hub writer handover checkpoint before shutting down the
     * old primary cleanly so the successor can prove handover continuity. */
    preparePlannedHandover(input: {
      readonly sourceManifestDigest: string;
      readonly targetManifestDigest: string;
      readonly transitionId?: string;
      readonly fromStep?: string;
      readonly toStep?: string;
      readonly backupDigest?: string;
      readonly actor: string;
    }) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const revocations = activeRevocationBodies(tx, nowMs);
        if (isManifestRevoked(input.targetManifestDigest, revocations, nowMs)) {
          return refuse("revoked-artifact");
        }
        const checkedTransition = validateHandoverTransition(tx, input, nowMs);
        if (!checkedTransition.ok) return checkedTransition;

        const pendingRow = first<{ count: bigint }>(
          tx,
          sql`SELECT count(*) AS count FROM attempt WHERE p='work' AND terminal IS NULL`,
        );
        const pendingCount = Number(pendingRow?.count ?? 0);
        const handoverId = `handover-${nowMs}-${crypto.randomUUID().slice(0, 12)}`;
        tx.run(
          sql`UPDATE rollout_handover SET status='aborted'
            WHERE p='directory' AND status='prepared'`,
        );
        tx.run(
          sql`INSERT INTO rollout_handover(
              p,handover_id,source_manifest_digest,target_manifest_digest,
              transition_id,from_step,to_step,backup_digest,pending_count,
              status,prepared_by,prepared_at_ms,completed_at_ms
            ) VALUES (
              'directory',${handoverId},${input.sourceManifestDigest},${input.targetManifestDigest},
              ${input.transitionId ?? null},${input.fromStep ?? null},${input.toStep ?? null},
              ${input.backupDigest ?? null},${pendingCount},'prepared',${input.actor},${nowMs},NULL
            )`,
        );
        appendRolloutAudit(tx, {
          action: "handover.prepare",
          actor: input.actor,
          scope: "hub",
          evidence: {
            handoverId,
            sourceManifestDigest: input.sourceManifestDigest,
            targetManifestDigest: input.targetManifestDigest,
            transitionId: input.transitionId ?? null,
            backupDigest: input.backupDigest ?? null,
            pendingCount,
          },
          recordedAtMs: nowMs,
          result: "prepared",
        });
        return { ...changed, handoverId, pendingCount };
      });
    },

    /** Marks a prepared planned handover complete once the successor is verified. */
    completePlannedHandover(handoverId: string, actor: string) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const updated = tx.all<{
          handover_id: string;
          transition_id: string | null;
          to_step: string | null;
        }>(
          sql`UPDATE rollout_handover
            SET status='completed', completed_at_ms=${nowMs}
            WHERE p='directory' AND handover_id=${handoverId} AND status='prepared'
            RETURNING handover_id, transition_id, to_step`,
        );
        if (updated.length === 0) return refuse("not-found");
        const toStep = updated[0]?.to_step ?? null;
        const transitionId = updated[0]?.transition_id ?? null;
        if (toStep || transitionId) {
          ensureRolloutStateRow(tx);
          tx.run(
            sql`UPDATE rollout_state
              SET current_step=COALESCE(${toStep}, current_step),
                  active_transition_id=COALESCE(${transitionId}, active_transition_id)
              WHERE p='directory' AND singleton=1`,
          );
        }
        appendRolloutAudit(tx, {
          action: "handover.complete",
          actor,
          scope: "hub",
          evidence: { handoverId, toStep },
          recordedAtMs: nowMs,
          result: "completed",
        });
        return { ...changed, handoverId };
      });
    },

    /** Computes a canonical digest of the Hub's current rollout state for diagnostics/tests. */
    rolloutStateDigest: () =>
      readQuery(() =>
        digestCanonical({
          state: readRolloutState(readDb),
          revocations: readRolloutRevocations(readDb).map(
            (r) => r.revocationId,
          ),
          reservations: readRolloutReservations(readDb).map((r) => ({
            id: r.reservationId,
            status: r.status,
          })),
        }),
      ),
  };
}
