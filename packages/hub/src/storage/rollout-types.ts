// Scope: typed domain records for the Hub's durable rolling-upgrade authority
// and viewer exchange-version session bindings.
import type {
  InstallationInventory,
  SignedReleaseManifestV2,
  SignedRevocation,
  SignedTransition,
} from "@jig/protocol/rolling-upgrade";
import type { SwitchPermission } from "@jig/protocol/rolling-upgrade-host";
import type { FailedProbeSummary } from "@jig/protocol/rolling-upgrade-viewer";

export type RolloutLifecycleState =
  | "idle"
  | "active"
  | "paused"
  | "halted"
  | "outage-scheduled"
  | "blocked";

export interface ScheduledOutageRecord {
  readonly transitionId: string;
  readonly scopes: readonly string[];
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly backupDigest?: string;
  readonly admissionsClosedAtMs: number;
  readonly drainedAtMs?: number;
  readonly excludedWritersVerified: boolean;
  readonly scheduledBy: string;
}

export interface StoredRolloutState {
  readonly rolloutGeneration: number;
  readonly highestSequence: number;
  readonly activeTransitionId: string | null;
  readonly currentStep: string | null;
  readonly targetStep: string | null;
  readonly state: RolloutLifecycleState;
  readonly pauseReason: string | null;
  readonly pausedBy: string | null;
  readonly pausedAtMs: number | null;
  readonly outage: ScheduledOutageRecord | null;
  readonly failedProbe: FailedProbeSummary | null;
  readonly owner: string | null;
}

export interface StoredRolloutManifest {
  readonly manifestDigest: string;
  readonly sequence: number;
  readonly manifestId: string;
  readonly signed: SignedReleaseManifestV2;
  readonly recordedAtMs: number;
  readonly recordedBy: string;
}

export interface StoredRolloutTransition {
  readonly transitionId: string;
  readonly sequence: number;
  readonly kind: "rolling" | "paused-incompatible";
  readonly sourceManifestDigest: string;
  readonly targetManifestDigest: string;
  readonly expiresAtMs: number;
  readonly signed: SignedTransition;
  readonly recordedAtMs: number;
  readonly recordedBy: string;
}

export interface StoredRolloutRevocation {
  readonly revocationId: string;
  readonly sequence: number;
  readonly effectiveAtMs: number;
  readonly signed: SignedRevocation;
  readonly recordedAtMs: number;
  readonly recordedBy: string;
}

export interface StoredRolloutApproval {
  readonly approvalId: string;
  readonly transitionId: string;
  readonly preauthorized: boolean;
  readonly scopes: readonly string[];
  readonly installations: readonly string[];
  readonly maxUnavailable: number;
  readonly windowStartMs: number | null;
  readonly windowEndMs: number | null;
  readonly announcedPause: boolean;
  readonly expiresAtMs: number;
  readonly approvedBy: string;
  readonly approvedAtMs: number;
  readonly revokedAtMs: number | null;
}

export type HostReservationStatus =
  | "reserved"
  | "permission-issued"
  | "switched"
  | "fenced"
  | "settled"
  | "aborted";

export interface StoredHostReservation {
  readonly reservationId: string;
  readonly hostId: string;
  readonly fromStep: string;
  readonly toStep: string;
  readonly scopes: readonly string[];
  readonly status: HostReservationStatus;
  readonly permissionId: string | null;
  readonly updatedAtMs: number;
}

export interface StoredRolloutReservation {
  readonly reservationId: string;
  readonly rolloutGeneration: number;
  readonly transitionId: string;
  readonly fromStep: string;
  readonly toStep: string;
  readonly scopes: readonly string[];
  readonly permittedStates: readonly string[];
  readonly status: "active" | "settled" | "cancelled" | "fenced";
  readonly createdBy: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly settledAtMs: number | null;
  readonly hosts: readonly StoredHostReservation[];
}

export interface StoredSwitchPermission {
  readonly permissionId: string;
  readonly reservationId: string;
  readonly hostId: string;
  readonly incarnation: string;
  readonly rolloutGeneration: number;
  readonly transitionId: string;
  readonly fromStep: string;
  readonly toStep: string;
  readonly signed: SwitchPermission;
  readonly status: "issued" | "consumed" | "fenced" | "expired" | "aborted";
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly settledAtMs: number | null;
}

export interface StoredInstallationInventory {
  readonly installationId: string;
  readonly role: InstallationInventory["role"];
  readonly platform: string;
  readonly status: InstallationInventory["status"];
  readonly inventory: InstallationInventory;
  readonly activeManifestDigest: string | null;
  readonly stagedManifestDigest: string | null;
  readonly currentStep: string | null;
  readonly rolloutGeneration: number;
  readonly outstandingJobs: number;
  readonly drainingJobs: number;
  readonly revocationCheckedAtMs: number | null;
  readonly lastContactAtMs: number;
  readonly updatedAtMs: number;
}

export interface StoredPlannedHandover {
  readonly handoverId: string;
  readonly sourceManifestDigest: string;
  readonly targetManifestDigest: string;
  readonly transitionId: string | null;
  readonly fromStep: string | null;
  readonly toStep: string | null;
  readonly backupDigest: string | null;
  readonly pendingCount: number;
  readonly status: "prepared" | "completed" | "aborted";
  readonly preparedBy: string;
  readonly preparedAtMs: number;
  readonly completedAtMs: number | null;
}

export interface StoredRolloutAudit {
  readonly auditId: string;
  readonly action: string;
  readonly actor: string;
  readonly scope: string;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly recordedAtMs: number;
  readonly result: string;
}

export interface ViewerExchangePolicyRecord {
  readonly exchangeVersion: number;
  readonly status: "admitted" | "withdrawn";
  readonly successorVersion: number | null;
  readonly updatedBy: string;
  readonly updatedAtMs: number;
}

export interface ViewerSessionBindingRecord {
  readonly bindingId: string;
  readonly principalId: string;
  readonly audience: "browser" | "cli" | "mcp";
  readonly exchangeVersion: number;
  readonly operations: Readonly<Record<string, number>>;
  readonly advisoryPackageDigest: string | null;
  readonly grantRevision: number;
  readonly negotiatedAtMs: number;
  readonly invalidatedAtMs: number | null;
  readonly invalidationReason: string | null;
}
