// Scope: unified redacted rolling-upgrade status projector shared by Fleet
// Health (`POST /feed/rollout/status`) and the Hub admin command. Authorizes
// every installation row against the caller's current fleetScope BEFORE
// redaction and BEFORE computing any derived total, so a restricted viewer
// sees neither rows nor counts for installations outside their scope.
import type { FleetScope } from "../core/viewer/ports.ts";
import type {
  RedactedInstallationStatus,
  RedactedRolloutStatus,
  RolloutApprovalSummary,
} from "@jig/protocol/rolling-upgrade-viewer";
import type { RecoveredHubStorage } from "../storage/recovered.ts";
import type {
  StoredInstallationInventory,
  StoredRolloutApproval,
  StoredRolloutState,
  StoredRolloutTransition,
} from "../storage/rollout-types.ts";
import { activeHeldHosts } from "../storage/rollout-batches.ts";
import { DEFAULT_UNREACHABLE_MS } from "../storage/rollout.ts";

export interface RolloutStatusCaller {
  readonly principalId: string;
  readonly fleetScope: FleetScope;
  readonly visibleHostIds: readonly string[];
  readonly isAdmin?: boolean;
}

export interface ProjectRolloutOptions {
  readonly nowMs: number;
  readonly installationId?: string;
  readonly unreachableAfterMs?: number;
  readonly revocationFreshnessBoundMs?: number;
  readonly currentManifestDigest?: string;
}

const DEFAULT_REVOCATION_FRESHNESS_MS = 24 * 3_600_000;

function isVisibleInstallation(
  entry: StoredInstallationInventory,
  caller: RolloutStatusCaller,
): boolean {
  if (caller.isAdmin || caller.fleetScope === "all") return true;
  if (caller.fleetScope === "none") return false;
  // Owned and team-scoped viewers only see installations in their authorized host set.
  if (entry.role === "hub") return false;
  if (caller.visibleHostIds.includes(entry.installationId)) return true;
  if (
    entry.inventory.hostId &&
    caller.visibleHostIds.includes(entry.inventory.hostId)
  ) {
    return true;
  }
  return (
    caller.fleetScope === "owned" &&
    entry.inventory.ownerPrincipalId === caller.principalId
  );
}

function summarizeApproval(
  approvals: readonly StoredRolloutApproval[],
  transitionId: string | null,
  nowMs: number,
): RolloutApprovalSummary {
  const relevant = transitionId
    ? approvals.filter((a) => a.transitionId === transitionId)
    : approvals;
  const active = relevant.find(
    (a) => a.revokedAtMs === null && nowMs < a.expiresAtMs,
  );
  if (active) {
    return {
      status: active.preauthorized ? "preauthorized" : "operator-approved",
      preauthorized: active.preauthorized,
      approvedBy: active.approvedBy,
      approvedAtMs: active.approvedAtMs,
      expiresAtMs: active.expiresAtMs,
      maxUnavailableHosts: active.maxUnavailable,
      ...(active.windowStartMs !== null
        ? { windowStartMs: active.windowStartMs }
        : {}),
      ...(active.windowEndMs !== null
        ? { windowEndMs: active.windowEndMs }
        : {}),
      announcedPause: active.announcedPause,
    };
  }
  const latest = relevant[0];
  if (!latest) {
    return { status: "none", preauthorized: false };
  }
  return {
    status: latest.revokedAtMs !== null ? "revoked" : "expired",
    preauthorized: latest.preauthorized,
    approvedBy: latest.approvedBy,
    approvedAtMs: latest.approvedAtMs,
    expiresAtMs: latest.expiresAtMs,
  };
}

function installationNextAction(
  entry: StoredInstallationInventory,
  effectiveStatus: RedactedInstallationStatus["status"],
  revocationFresh: boolean,
  packageSetStatus: RedactedInstallationStatus["packageSetStatus"],
  targetDigest: string | null,
): string {
  if (packageSetStatus === "revoked" || effectiveStatus === "revoked") {
    return "Reinstall a non-revoked signed package set and re-enroll.";
  }
  if (effectiveStatus === "fenced") {
    return "Reconnect to reconcile local pin with Hub reservation or settle via new transition.";
  }
  if (!revocationFresh) {
    return "Refresh signed revocation check before resuming managed work.";
  }
  if (effectiveStatus === "unreachable") {
    return "Restore host connectivity and verify active package digests.";
  }
  if (effectiveStatus === "draining") {
    return "Wait for draining jobs and outbox to settle before switching.";
  }
  if (packageSetStatus === "mismatch") {
    return "Switch to an explicitly approved combination in the active signed transition.";
  }
  if (targetDigest && entry.activeManifestDigest !== targetDigest) {
    return "Await operator approval and single-use switch permission for target release.";
  }
  return "No action required.";
}

function targetDigestsForTransition(
  activeTransition: StoredRolloutTransition | undefined,
  targetStep: string | null,
): Record<string, string> {
  if (!activeTransition) return {};
  const finalStep =
    activeTransition.signed.transition.steps.find(
      (s) => s.step === targetStep,
    ) ?? activeTransition.signed.transition.steps.at(-1);
  if (!finalStep) return {};
  const out: Record<string, string> = {
    hub: finalStep.hub,
    app: finalStep.app,
    dispatcher: finalStep.dispatcher,
    harness: finalStep.harness,
  };
  if (finalStep.front !== "absent-optional") out.front = finalStep.front;
  if (finalStep.integration !== "absent-optional")
    out.integration = finalStep.integration;
  if (finalStep.plugin !== "absent-optional") out.plugin = finalStep.plugin;
  return out;
}

function summarizeComponentsAndRevocation(
  entry: StoredInstallationInventory,
  revocations: ReturnType<RecoveredHubStorage["activeRolloutRevocations"]>,
): {
  readonly currentDigests: Record<string, string>;
  readonly stagedDigests: Record<string, string>;
  readonly absentOptionalComponents: string[];
  readonly componentRevoked: boolean;
} {
  const currentDigests: Record<string, string> = {};
  const stagedDigests: Record<string, string> = {};
  const absentOptionalComponents: string[] = [];
  let componentRevoked = Boolean(
    entry.activeManifestDigest &&
      revocations.some((rev) =>
        rev.revokedManifestDigests.includes(
          entry.activeManifestDigest as string,
        ),
      ),
  );

  for (const comp of entry.inventory.components) {
    const key = comp.toolId
      ? `${comp.component}:${comp.toolId}`
      : comp.component;
    if (comp.status === "absent-optional") {
      absentOptionalComponents.push(key);
      continue;
    }
    if (comp.activeDigest) {
      currentDigests[key] = comp.activeDigest;
      if (
        revocations.some((rev) =>
          rev.revokedComponentDigests.includes(comp.activeDigest as string),
        )
      ) {
        componentRevoked = true;
      }
    }
    if (comp.stagedDigest) stagedDigests[key] = comp.stagedDigest;
  }
  return {
    currentDigests,
    stagedDigests,
    absentOptionalComponents,
    componentRevoked,
  };
}

function classifyPackageSetStatus(input: {
  readonly entry: StoredInstallationInventory;
  readonly componentRevoked: boolean;
  readonly effectiveStatus: RedactedInstallationStatus["status"];
  readonly activeTransition: StoredRolloutTransition | undefined;
  readonly targetManifestDigest: string | null;
  readonly currentManifestDigest: string | undefined;
}): RedactedInstallationStatus["packageSetStatus"] {
  const {
    entry,
    componentRevoked,
    effectiveStatus,
    activeTransition,
    targetManifestDigest,
    currentManifestDigest,
  } = input;
  if (componentRevoked || effectiveStatus === "revoked") return "revoked";
  if (
    targetManifestDigest &&
    entry.activeManifestDigest === targetManifestDigest
  )
    return "current";
  const inAllowedStep =
    activeTransition !== undefined &&
    entry.currentStep !== null &&
    activeTransition.signed.transition.steps.some(
      (s) => s.step === entry.currentStep,
    );
  if (inAllowedStep) return "mixed-allowed";
  if (
    !activeTransition &&
    currentManifestDigest &&
    entry.activeManifestDigest === currentManifestDigest
  ) {
    return "current";
  }
  if (!entry.activeManifestDigest) return "unknown";
  return activeTransition ? "mismatch" : "current";
}

function isUnavailableInstallation(
  installationId: string,
  effectiveStatus: RedactedInstallationStatus["status"],
  heldHosts: ReadonlySet<string>,
): boolean {
  return (
    effectiveStatus === "unreachable" ||
    effectiveStatus === "draining" ||
    effectiveStatus === "fenced" ||
    effectiveStatus === "revoked" ||
    heldHosts.has(installationId)
  );
}

function projectInstallationRow(
  entry: StoredInstallationInventory,
  ctx: {
    readonly nowMs: number;
    readonly unreachableAfterMs: number;
    readonly freshnessBoundMs: number;
    readonly revocations: ReturnType<
      RecoveredHubStorage["activeRolloutRevocations"]
    >;
    readonly activeTransition: StoredRolloutTransition | undefined;
    readonly targetManifestDigest: string | null;
    readonly currentManifestDigest: string | undefined;
    readonly targetDigests: Record<string, string>;
    readonly heldHosts: ReadonlySet<string>;
  },
): {
  readonly row: RedactedInstallationStatus;
  readonly unavailable: boolean;
  readonly upgraded: boolean;
} {
  const {
    currentDigests,
    stagedDigests,
    absentOptionalComponents,
    componentRevoked,
  } = summarizeComponentsAndRevocation(entry, ctx.revocations);
  const staleContact =
    ctx.nowMs - entry.lastContactAtMs > ctx.unreachableAfterMs;
  const effectiveStatus: RedactedInstallationStatus["status"] =
    entry.status === "active" && staleContact ? "unreachable" : entry.status;
  const revocationFresh =
    entry.revocationCheckedAtMs !== null
      ? ctx.nowMs - entry.revocationCheckedAtMs <= ctx.freshnessBoundMs
      : entry.role === "hub";
  const packageSetStatus = classifyPackageSetStatus({
    entry,
    componentRevoked,
    effectiveStatus,
    activeTransition: ctx.activeTransition,
    targetManifestDigest: ctx.targetManifestDigest,
    currentManifestDigest: ctx.currentManifestDigest,
  });

  const row: RedactedInstallationStatus = {
    installationId: entry.installationId,
    role: entry.role,
    platform: entry.platform,
    status: effectiveStatus,
    currentDigests,
    targetDigests: ctx.targetDigests,
    drainingJobs: entry.drainingJobs,
    outstandingJobs: entry.outstandingJobs,
    revocationFresh,
    packageSetStatus,
    safeNextAction: installationNextAction(
      entry,
      effectiveStatus,
      revocationFresh,
      packageSetStatus,
      ctx.targetManifestDigest,
    ),
    ...(entry.inventory.label ? { label: entry.inventory.label } : {}),
    ...(entry.inventory.lastCheckAtMs !== undefined
      ? { lastCheckAtMs: entry.inventory.lastCheckAtMs }
      : {}),
    lastContactAtMs: entry.lastContactAtMs,
    updateAgeMs: Math.max(0, ctx.nowMs - entry.updatedAtMs),
    ...(entry.currentStep !== null ? { currentStep: entry.currentStep } : {}),
    ...(entry.inventory.ownerPrincipalId
      ? { owner: entry.inventory.ownerPrincipalId }
      : {}),
    ...(Object.keys(stagedDigests).length > 0 ? { stagedDigests } : {}),
    ...(absentOptionalComponents.length > 0
      ? { absentOptionalComponents }
      : {}),
  };
  return {
    row,
    unavailable: isUnavailableInstallation(
      entry.installationId,
      effectiveStatus,
      ctx.heldHosts,
    ),
    upgraded:
      ctx.targetManifestDigest !== null &&
      entry.activeManifestDigest === ctx.targetManifestDigest,
  };
}

function fleetSafeNextAction(
  state: StoredRolloutState,
  activeTransition: StoredRolloutTransition | undefined,
  remainingOverlapMs: number | null,
  drainingJobsTotal: number,
): string {
  if (state.state === "halted") {
    return state.failedProbe !== null
      ? `Rollout halted after failed ${state.failedProbe.probeKind} probe; verify cause and recover along a tested path.`
      : "Rollout halted; reconcile revocations or issue a higher-sequence recovery transition.";
  }
  if (state.state === "outage-scheduled") {
    return "Complete scheduled outage drain, backup, target install, and explicit reopen verification.";
  }
  if (state.state === "paused") {
    return "Review pause reason and resume rollout or retain current verified combination.";
  }
  if (remainingOverlapMs === 0 && activeTransition) {
    return "Transition overlap expired; close affected admissions and upgrade remaining clients.";
  }
  if (state.state === "active") {
    return drainingJobsTotal > 0
      ? "Wait for draining jobs to settle before advancing the next batch."
      : "Verify current batch health and reserve the next eligible batch.";
  }
  return "Fleet is steady on the verified release set.";
}

function optionalFleetMeta(
  canSeeFleetMeta: boolean,
  state: StoredRolloutState,
  currentManifestDigest: string | undefined,
  targetManifestDigest: string | null,
  remainingOverlapMs: number | null,
): Partial<RedactedRolloutStatus> {
  if (!canSeeFleetMeta) return {};
  return {
    ...(state.activeTransitionId !== null
      ? { activeTransitionId: state.activeTransitionId }
      : {}),
    ...(state.currentStep !== null ? { currentStep: state.currentStep } : {}),
    ...(state.targetStep !== null ? { targetStep: state.targetStep } : {}),
    ...(currentManifestDigest ? { currentManifestDigest } : {}),
    ...(targetManifestDigest !== null ? { targetManifestDigest } : {}),
    ...(remainingOverlapMs !== null ? { remainingOverlapMs } : {}),
    ...(state.failedProbe !== null ? { failedProbe: state.failedProbe } : {}),
    ...(state.owner !== null ? { owner: state.owner } : {}),
    ...(state.pauseReason !== null ? { pauseReason: state.pauseReason } : {}),
  };
}

/** Projects the Hub's rolling-upgrade state into a redacted, fleet-scope-authorized
 * status object identical across Fleet Health and the administration CLI. */
export function projectRolloutStatus(
  hub: Pick<
    RecoveredHubStorage,
    | "rolloutState"
    | "rolloutTransitions"
    | "rolloutApprovals"
    | "rolloutReservations"
    | "rolloutInventory"
    | "activeRolloutRevocations"
    | "admittedViewerExchangeVersions"
    | "withdrawnViewerExchangeVersions"
  >,
  caller: RolloutStatusCaller,
  options: ProjectRolloutOptions,
): RedactedRolloutStatus {
  const nowMs = options.nowMs;
  const state = hub.rolloutState();
  const activeTransition = state.activeTransitionId
    ? hub
        .rolloutTransitions()
        .find((t) => t.transitionId === state.activeTransitionId)
    : undefined;
  const targetManifestDigest = activeTransition?.targetManifestDigest ?? null;
  const revocations = hub.activeRolloutRevocations();
  const heldHosts = activeHeldHosts(hub.rolloutReservations());

  // AUTHORIZE BEFORE REDACTION AND BEFORE COMPUTING ANY DERIVED TOTAL.
  const authorizedInventory = hub
    .rolloutInventory()
    .filter((entry) => isVisibleInstallation(entry, caller))
    .filter(
      (entry) =>
        options.installationId === undefined ||
        entry.installationId === options.installationId,
    );

  const projected = authorizedInventory.map((entry) =>
    projectInstallationRow(entry, {
      nowMs,
      unreachableAfterMs: options.unreachableAfterMs ?? DEFAULT_UNREACHABLE_MS,
      freshnessBoundMs:
        options.revocationFreshnessBoundMs ?? DEFAULT_REVOCATION_FRESHNESS_MS,
      revocations,
      activeTransition,
      targetManifestDigest,
      currentManifestDigest: options.currentManifestDigest,
      targetDigests: targetDigestsForTransition(
        activeTransition,
        state.targetStep,
      ),
      heldHosts,
    }),
  );

  const installations = projected.map((item) => item.row);
  const drainingJobsTotal = installations.reduce(
    (sum, item) => sum + item.drainingJobs,
    0,
  );
  const unavailableCapacity = projected.filter(
    (item) => item.unavailable,
  ).length;
  const upgradedInstallations = projected.filter(
    (item) => item.upgraded,
  ).length;
  const remainingOverlapMs =
    activeTransition !== undefined
      ? Math.max(0, activeTransition.expiresAtMs - nowMs)
      : null;
  const canSeeFleetMeta = caller.isAdmin || caller.fleetScope !== "none";

  return {
    rolloutGeneration: canSeeFleetMeta ? state.rolloutGeneration : 0,
    state: canSeeFleetMeta ? state.state : "idle",
    approval: canSeeFleetMeta
      ? summarizeApproval(
          hub.rolloutApprovals(),
          state.activeTransitionId,
          nowMs,
        )
      : { status: "none", preauthorized: false },
    drainingJobs: drainingJobsTotal,
    unavailableCapacity,
    visibleInstallations: installations.length,
    upgradedInstallations,
    safeNextAction: canSeeFleetMeta
      ? fleetSafeNextAction(
          state,
          activeTransition,
          remainingOverlapMs,
          drainingJobsTotal,
        )
      : "Fleet rollout visibility is outside your current scope.",
    supportedViewerExchangeVersions: [...hub.admittedViewerExchangeVersions()],
    withdrawnViewerExchangeVersions: [...hub.withdrawnViewerExchangeVersions()],
    installations,
    ...optionalFleetMeta(
      canSeeFleetMeta,
      state,
      options.currentManifestDigest,
      targetManifestDigest,
      remainingOverlapMs,
    ),
  };
}
