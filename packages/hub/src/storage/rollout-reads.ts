// Scope: read-only SQLite helpers for rolling-upgrade state, signed artifacts,
// approvals, reservations, switch permissions, inventory, handovers, and audit.
import type {
  InstallationInventory,
  RevocationBody,
  SignedReleaseManifestV2,
  SignedRevocation,
  SignedTransition,
} from "@jig/protocol/rolling-upgrade";
import type { SwitchPermission } from "@jig/protocol/rolling-upgrade-host";
import type { FailedProbeSummary } from "@jig/protocol/rolling-upgrade-viewer";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type {
  HostReservationStatus,
  RolloutLifecycleState,
  ScheduledOutageRecord,
  StoredHostReservation,
  StoredInstallationInventory,
  StoredPlannedHandover,
  StoredRolloutApproval,
  StoredRolloutAudit,
  StoredRolloutManifest,
  StoredRolloutReservation,
  StoredRolloutRevocation,
  StoredRolloutState,
  StoredRolloutTransition,
  StoredSwitchPermission,
} from "./rollout-types.ts";

interface StateRow {
  rollout_generation: bigint;
  highest_sequence: bigint;
  active_transition_id: string | null;
  current_step: string | null;
  target_step: string | null;
  state: RolloutLifecycleState;
  pause_reason: string | null;
  paused_by: string | null;
  paused_at_ms: bigint | null;
  outage_json: string | null;
  failed_probe_json: string | null;
  owner: string | null;
}

const DEFAULT_STATE: StoredRolloutState = {
  rolloutGeneration: 0,
  highestSequence: 0,
  activeTransitionId: null,
  currentStep: null,
  targetStep: null,
  state: "idle",
  pauseReason: null,
  pausedBy: null,
  pausedAtMs: null,
  outage: null,
  failedProbe: null,
  owner: null,
};

export function readRolloutState(tx: Queries): StoredRolloutState {
  const row = first<StateRow>(
    tx,
    sql`SELECT rollout_generation,highest_sequence,active_transition_id,current_step,
        target_step,state,pause_reason,paused_by,paused_at_ms,outage_json,failed_probe_json,owner
      FROM rollout_state WHERE p='directory' AND singleton=1`,
  );
  if (!row) return DEFAULT_STATE;
  return {
    rolloutGeneration: storedInteger(
      row.rollout_generation,
      "rollout_state.rollout_generation",
    ),
    highestSequence: storedInteger(
      row.highest_sequence,
      "rollout_state.highest_sequence",
    ),
    activeTransitionId: row.active_transition_id,
    currentStep: row.current_step,
    targetStep: row.target_step,
    state: row.state,
    pauseReason: row.pause_reason,
    pausedBy: row.paused_by,
    pausedAtMs:
      row.paused_at_ms === null
        ? null
        : storedInteger(row.paused_at_ms, "rollout_state.paused_at_ms"),
    outage:
      row.outage_json === null
        ? null
        : (parseStoredJson(row.outage_json) as ScheduledOutageRecord),
    failedProbe:
      row.failed_probe_json === null
        ? null
        : (parseStoredJson(row.failed_probe_json) as FailedProbeSummary),
    owner: row.owner,
  };
}

export function ensureRolloutStateRow(tx: Queries): StoredRolloutState {
  const existing = first<StateRow>(
    tx,
    sql`SELECT rollout_generation,highest_sequence,active_transition_id,current_step,
        target_step,state,pause_reason,paused_by,paused_at_ms,outage_json,failed_probe_json,owner
      FROM rollout_state WHERE p='directory' AND singleton=1`,
  );
  if (existing) return readRolloutState(tx);
  tx.run(
    sql`INSERT INTO rollout_state(p,singleton,rollout_generation,highest_sequence,state)
      VALUES ('directory',1,0,0,'idle')`,
  );
  return DEFAULT_STATE;
}

export function appendRolloutAudit(
  tx: Queries,
  input: {
    readonly action: string;
    readonly actor: string;
    readonly scope: string;
    readonly evidence: Readonly<Record<string, unknown>>;
    readonly recordedAtMs: number;
    readonly result: string;
  },
): string {
  const auditId = `audit-${input.recordedAtMs}-${crypto.randomUUID().slice(0, 12)}`;
  tx.run(
    sql`INSERT INTO rollout_audit(p,audit_id,action,actor,scope,evidence_json,recorded_at_ms,result)
      VALUES ('directory',${auditId},${input.action},${input.actor},${input.scope},
        ${canonicalJson(input.evidence)},${input.recordedAtMs},${input.result})`,
  );
  return auditId;
}

export function readRolloutManifests(
  tx: Queries,
): readonly StoredRolloutManifest[] {
  return tx
    .all<{
      manifest_digest: string;
      sequence: bigint;
      manifest_id: string;
      signed_json: string;
      recorded_at_ms: bigint;
      recorded_by: string;
    }>(
      sql`SELECT manifest_digest,sequence,manifest_id,signed_json,recorded_at_ms,recorded_by
        FROM rollout_manifest WHERE p='directory' ORDER BY sequence DESC, manifest_digest`,
    )
    .map((row) => ({
      manifestDigest: row.manifest_digest,
      sequence: storedInteger(row.sequence, "rollout_manifest.sequence"),
      manifestId: row.manifest_id,
      signed: parseStoredJson(row.signed_json) as SignedReleaseManifestV2,
      recordedAtMs: storedInteger(
        row.recorded_at_ms,
        "rollout_manifest.recorded_at_ms",
      ),
      recordedBy: row.recorded_by,
    }));
}

export function readRolloutTransitions(
  tx: Queries,
): readonly StoredRolloutTransition[] {
  return tx
    .all<{
      transition_id: string;
      sequence: bigint;
      kind: "rolling" | "paused-incompatible";
      source_manifest_digest: string;
      target_manifest_digest: string;
      expires_at_ms: bigint;
      signed_json: string;
      recorded_at_ms: bigint;
      recorded_by: string;
    }>(
      sql`SELECT transition_id,sequence,kind,source_manifest_digest,target_manifest_digest,
          expires_at_ms,signed_json,recorded_at_ms,recorded_by
        FROM rollout_transition WHERE p='directory' ORDER BY sequence DESC, transition_id`,
    )
    .map((row) => ({
      transitionId: row.transition_id,
      sequence: storedInteger(row.sequence, "rollout_transition.sequence"),
      kind: row.kind,
      sourceManifestDigest: row.source_manifest_digest,
      targetManifestDigest: row.target_manifest_digest,
      expiresAtMs: storedInteger(
        row.expires_at_ms,
        "rollout_transition.expires_at_ms",
      ),
      signed: parseStoredJson(row.signed_json) as SignedTransition,
      recordedAtMs: storedInteger(
        row.recorded_at_ms,
        "rollout_transition.recorded_at_ms",
      ),
      recordedBy: row.recorded_by,
    }));
}

export function readRolloutTransition(
  tx: Queries,
  transitionId: string,
): StoredRolloutTransition | undefined {
  return readRolloutTransitions(tx).find(
    (t) => t.transitionId === transitionId,
  );
}

export function readRolloutRevocations(
  tx: Queries,
): readonly StoredRolloutRevocation[] {
  return tx
    .all<{
      revocation_id: string;
      sequence: bigint;
      effective_at_ms: bigint;
      signed_json: string;
      recorded_at_ms: bigint;
      recorded_by: string;
    }>(
      sql`SELECT revocation_id,sequence,effective_at_ms,signed_json,recorded_at_ms,recorded_by
        FROM rollout_revocation WHERE p='directory' ORDER BY sequence DESC, revocation_id`,
    )
    .map((row) => ({
      revocationId: row.revocation_id,
      sequence: storedInteger(row.sequence, "rollout_revocation.sequence"),
      effectiveAtMs: storedInteger(
        row.effective_at_ms,
        "rollout_revocation.effective_at_ms",
      ),
      signed: parseStoredJson(row.signed_json) as SignedRevocation,
      recordedAtMs: storedInteger(
        row.recorded_at_ms,
        "rollout_revocation.recorded_at_ms",
      ),
      recordedBy: row.recorded_by,
    }));
}

export function activeRevocationBodies(
  tx: Queries,
  nowMs: number,
): readonly RevocationBody[] {
  return readRolloutRevocations(tx)
    .map((row) => row.signed.revocation)
    .filter((rev) => nowMs >= rev.effectiveAtMs);
}

export function readRolloutApprovals(
  tx: Queries,
): readonly StoredRolloutApproval[] {
  return tx
    .all<{
      approval_id: string;
      transition_id: string;
      preauthorized: bigint;
      scopes_json: string;
      installations_json: string;
      max_unavailable: bigint;
      window_start_ms: bigint | null;
      window_end_ms: bigint | null;
      announced_pause: bigint;
      expires_at_ms: bigint;
      approved_by: string;
      approved_at_ms: bigint;
      revoked_at_ms: bigint | null;
    }>(
      sql`SELECT approval_id,transition_id,preauthorized,scopes_json,installations_json,
          max_unavailable,window_start_ms,window_end_ms,announced_pause,expires_at_ms,
          approved_by,approved_at_ms,revoked_at_ms
        FROM rollout_approval WHERE p='directory' ORDER BY approved_at_ms DESC, approval_id`,
    )
    .map((row) => ({
      approvalId: row.approval_id,
      transitionId: row.transition_id,
      preauthorized: Number(row.preauthorized) === 1,
      scopes: parseStoredJson(row.scopes_json) as readonly string[],
      installations: parseStoredJson(
        row.installations_json,
      ) as readonly string[],
      maxUnavailable: storedInteger(
        row.max_unavailable,
        "rollout_approval.max_unavailable",
      ),
      windowStartMs:
        row.window_start_ms === null
          ? null
          : storedInteger(
              row.window_start_ms,
              "rollout_approval.window_start_ms",
            ),
      windowEndMs:
        row.window_end_ms === null
          ? null
          : storedInteger(row.window_end_ms, "rollout_approval.window_end_ms"),
      announcedPause: Number(row.announced_pause) === 1,
      expiresAtMs: storedInteger(
        row.expires_at_ms,
        "rollout_approval.expires_at_ms",
      ),
      approvedBy: row.approved_by,
      approvedAtMs: storedInteger(
        row.approved_at_ms,
        "rollout_approval.approved_at_ms",
      ),
      revokedAtMs:
        row.revoked_at_ms === null
          ? null
          : storedInteger(row.revoked_at_ms, "rollout_approval.revoked_at_ms"),
    }));
}

export function readRolloutReservations(
  tx: Queries,
): readonly StoredRolloutReservation[] {
  const hostsByRes = new Map<string, StoredHostReservation[]>();
  const hostRows = tx.all<{
    reservation_id: string;
    host_id: string;
    from_step: string;
    to_step: string;
    scopes_json: string;
    status: HostReservationStatus;
    permission_id: string | null;
    updated_at_ms: bigint;
  }>(
    sql`SELECT reservation_id,host_id,from_step,to_step,scopes_json,status,permission_id,updated_at_ms
      FROM rollout_host_reservation WHERE p='directory' ORDER BY reservation_id, host_id`,
  );
  for (const row of hostRows) {
    const list = hostsByRes.get(row.reservation_id) ?? [];
    list.push({
      reservationId: row.reservation_id,
      hostId: row.host_id,
      fromStep: row.from_step,
      toStep: row.to_step,
      scopes: parseStoredJson(row.scopes_json) as readonly string[],
      status: row.status,
      permissionId: row.permission_id,
      updatedAtMs: storedInteger(
        row.updated_at_ms,
        "rollout_host_reservation.updated_at_ms",
      ),
    });
    hostsByRes.set(row.reservation_id, list);
  }
  return tx
    .all<{
      reservation_id: string;
      rollout_generation: bigint;
      transition_id: string;
      from_step: string;
      to_step: string;
      scopes_json: string;
      permitted_states_json: string;
      status: "active" | "settled" | "cancelled" | "fenced";
      created_by: string;
      created_at_ms: bigint;
      expires_at_ms: bigint;
      settled_at_ms: bigint | null;
    }>(
      sql`SELECT reservation_id,rollout_generation,transition_id,from_step,to_step,
          scopes_json,permitted_states_json,status,created_by,created_at_ms,expires_at_ms,settled_at_ms
        FROM rollout_reservation WHERE p='directory' ORDER BY rollout_generation DESC, reservation_id`,
    )
    .map((row) => ({
      reservationId: row.reservation_id,
      rolloutGeneration: storedInteger(
        row.rollout_generation,
        "rollout_reservation.rollout_generation",
      ),
      transitionId: row.transition_id,
      fromStep: row.from_step,
      toStep: row.to_step,
      scopes: parseStoredJson(row.scopes_json) as readonly string[],
      permittedStates: parseStoredJson(
        row.permitted_states_json,
      ) as readonly string[],
      status: row.status,
      createdBy: row.created_by,
      createdAtMs: storedInteger(
        row.created_at_ms,
        "rollout_reservation.created_at_ms",
      ),
      expiresAtMs: storedInteger(
        row.expires_at_ms,
        "rollout_reservation.expires_at_ms",
      ),
      settledAtMs:
        row.settled_at_ms === null
          ? null
          : storedInteger(
              row.settled_at_ms,
              "rollout_reservation.settled_at_ms",
            ),
      hosts: hostsByRes.get(row.reservation_id) ?? [],
    }));
}

export function readSwitchPermission(
  tx: Queries,
  permissionId: string,
): StoredSwitchPermission | undefined {
  const row = first<{
    permission_id: string;
    reservation_id: string;
    host_id: string;
    incarnation: string;
    rollout_generation: bigint;
    transition_id: string;
    from_step: string;
    to_step: string;
    permission_json: string;
    status: "issued" | "consumed" | "fenced" | "expired" | "aborted";
    issued_at_ms: bigint;
    expires_at_ms: bigint;
    settled_at_ms: bigint | null;
  }>(
    tx,
    sql`SELECT permission_id,reservation_id,host_id,incarnation,rollout_generation,
        transition_id,from_step,to_step,permission_json,status,issued_at_ms,expires_at_ms,settled_at_ms
      FROM rollout_switch_permission WHERE p='directory' AND permission_id=${permissionId}`,
  );
  if (!row) return undefined;
  return {
    permissionId: row.permission_id,
    reservationId: row.reservation_id,
    hostId: row.host_id,
    incarnation: row.incarnation,
    rolloutGeneration: storedInteger(
      row.rollout_generation,
      "rollout_switch_permission.rollout_generation",
    ),
    transitionId: row.transition_id,
    fromStep: row.from_step,
    toStep: row.to_step,
    signed: parseStoredJson(row.permission_json) as SwitchPermission,
    status: row.status,
    issuedAtMs: storedInteger(
      row.issued_at_ms,
      "rollout_switch_permission.issued_at_ms",
    ),
    expiresAtMs: storedInteger(
      row.expires_at_ms,
      "rollout_switch_permission.expires_at_ms",
    ),
    settledAtMs:
      row.settled_at_ms === null
        ? null
        : storedInteger(
            row.settled_at_ms,
            "rollout_switch_permission.settled_at_ms",
          ),
  };
}

export function readRolloutInventory(
  tx: Queries,
): readonly StoredInstallationInventory[] {
  return tx
    .all<{
      installation_id: string;
      role: InstallationInventory["role"];
      platform: string;
      status: InstallationInventory["status"];
      inventory_json: string;
      active_manifest_digest: string | null;
      staged_manifest_digest: string | null;
      current_step: string | null;
      rollout_generation: bigint;
      outstanding_jobs: bigint;
      draining_jobs: bigint;
      revocation_checked_at_ms: bigint | null;
      last_contact_at_ms: bigint;
      updated_at_ms: bigint;
    }>(
      sql`SELECT installation_id,role,platform,status,inventory_json,active_manifest_digest,
          staged_manifest_digest,current_step,rollout_generation,outstanding_jobs,draining_jobs,
          revocation_checked_at_ms,last_contact_at_ms,updated_at_ms
        FROM rollout_inventory WHERE p='directory' ORDER BY installation_id`,
    )
    .map((row) => ({
      installationId: row.installation_id,
      role: row.role,
      platform: row.platform,
      status: row.status,
      inventory: parseStoredJson(row.inventory_json) as InstallationInventory,
      activeManifestDigest: row.active_manifest_digest,
      stagedManifestDigest: row.staged_manifest_digest,
      currentStep: row.current_step,
      rolloutGeneration: storedInteger(
        row.rollout_generation,
        "rollout_inventory.rollout_generation",
      ),
      outstandingJobs: storedInteger(
        row.outstanding_jobs,
        "rollout_inventory.outstanding_jobs",
      ),
      drainingJobs: storedInteger(
        row.draining_jobs,
        "rollout_inventory.draining_jobs",
      ),
      revocationCheckedAtMs:
        row.revocation_checked_at_ms === null
          ? null
          : storedInteger(
              row.revocation_checked_at_ms,
              "rollout_inventory.revocation_checked_at_ms",
            ),
      lastContactAtMs: storedInteger(
        row.last_contact_at_ms,
        "rollout_inventory.last_contact_at_ms",
      ),
      updatedAtMs: storedInteger(
        row.updated_at_ms,
        "rollout_inventory.updated_at_ms",
      ),
    }));
}

export function readLatestPreparedHandover(
  tx: Queries,
): StoredPlannedHandover | undefined {
  const row = first<{
    handover_id: string;
    source_manifest_digest: string;
    target_manifest_digest: string;
    transition_id: string | null;
    from_step: string | null;
    to_step: string | null;
    backup_digest: string | null;
    pending_count: bigint;
    status: "prepared" | "completed" | "aborted";
    prepared_by: string;
    prepared_at_ms: bigint;
    completed_at_ms: bigint | null;
  }>(
    tx,
    sql`SELECT handover_id,source_manifest_digest,target_manifest_digest,transition_id,
        from_step,to_step,backup_digest,pending_count,status,prepared_by,prepared_at_ms,completed_at_ms
      FROM rollout_handover WHERE p='directory' AND status='prepared'
      ORDER BY prepared_at_ms DESC LIMIT 1`,
  );
  if (!row) return undefined;
  return {
    handoverId: row.handover_id,
    sourceManifestDigest: row.source_manifest_digest,
    targetManifestDigest: row.target_manifest_digest,
    transitionId: row.transition_id,
    fromStep: row.from_step,
    toStep: row.to_step,
    backupDigest: row.backup_digest,
    pendingCount: storedInteger(
      row.pending_count,
      "rollout_handover.pending_count",
    ),
    status: row.status,
    preparedBy: row.prepared_by,
    preparedAtMs: storedInteger(
      row.prepared_at_ms,
      "rollout_handover.prepared_at_ms",
    ),
    completedAtMs:
      row.completed_at_ms === null
        ? null
        : storedInteger(
            row.completed_at_ms,
            "rollout_handover.completed_at_ms",
          ),
  };
}

export function readRolloutAudit(
  tx: Queries,
  limit = 100,
): readonly StoredRolloutAudit[] {
  return tx
    .all<{
      audit_id: string;
      action: string;
      actor: string;
      scope: string;
      evidence_json: string;
      recorded_at_ms: bigint;
      result: string;
    }>(
      sql`SELECT audit_id,action,actor,scope,evidence_json,recorded_at_ms,result
        FROM rollout_audit WHERE p='directory' ORDER BY recorded_at_ms DESC, audit_id DESC LIMIT ${limit}`,
    )
    .map((row) => ({
      auditId: row.audit_id,
      action: row.action,
      actor: row.actor,
      scope: row.scope,
      evidence: parseStoredJson(row.evidence_json) as Readonly<
        Record<string, unknown>
      >,
      recordedAtMs: storedInteger(
        row.recorded_at_ms,
        "rollout_audit.recorded_at_ms",
      ),
      result: row.result,
    }));
}
