// Scope: host-side rolling-upgrade handlers (`host.hello` v2,
// `rollout.switch-permission`, `rollout.switch-outcome`) and live rollout
// admission/re-verification guards invoked at every claim, renewal, and write.
import type { KeyObject } from "node:crypto";
import { randomUUID } from "node:crypto";
import {
  evaluateHostCombination,
  type HostComponentTuple,
  type InstallationInventory,
  isComponentDigestRevoked,
  isManifestRevoked,
  isTransitionRevoked,
  type StepComponentValue,
} from "@jig/protocol/rolling-upgrade";
import {
  HOST_HELLO_V2_REQUEST_SHAPE,
  type HostHelloV2Request,
  signVerifiedSelection,
  SWITCH_OUTCOME_REQUEST_SHAPE,
  type SwitchOutcomeRequest,
  SWITCH_PERMISSION_REQUEST_SHAPE,
  type SwitchPermissionRequest,
  type VerifiedSelectionBody,
} from "@jig/protocol/rolling-upgrade-host";
import type { IdentityContext } from "../identity/context.ts";
import { accepted } from "../identity/refusals.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandlers, HubReply, HubRequest } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/recovered.ts";
import { HUB_SCHEMA_VERSION } from "../storage/version.ts";

const DEFAULT_SELECTION_TTL_MS = 10 * 60_000;
const DEFAULT_REVOCATION_FRESHNESS_MS = 24 * 3_600_000;

export interface RolloutHostContext
  extends Pick<IdentityContext, "hub" | "instance" | "now"> {
  readonly hubSigningKey: KeyObject | string;
  /** The Hub's own measured package digest (`sha256:<hex>`). */
  readonly hubPackageDigest: string;
  readonly frontPackageDigest?: StepComponentValue;
  readonly selectionTtlMs?: number;
  readonly revocationFreshnessBoundMs?: number;
}

function enrolledCaller({ principal }: HubRequest) {
  if (principal.kind !== "host") throw new RequestRefusal("unauthorized");
  return principal;
}

function componentDigestFromList(
  components: HostHelloV2Request["payload"]["activeComponents"],
  name: string,
): StepComponentValue | undefined {
  const entry = components.find((c) => c.component === name);
  if (!entry) return undefined;
  if (entry.status === "absent-optional") return "absent-optional";
  return entry.activeDigest ?? entry.installedDigest;
}

function toolPluginsFromList(
  components: HostHelloV2Request["payload"]["activeComponents"],
): Readonly<Record<string, StepComponentValue>> | undefined {
  const plugins = components.filter(
    (c) => c.component === "plugin" && c.toolId !== undefined,
  );
  if (plugins.length === 0) return undefined;
  const out: Record<string, StepComponentValue> = {};
  for (const entry of plugins) {
    if (!entry.toolId) continue;
    out[entry.toolId] =
      entry.status === "absent-optional"
        ? "absent-optional"
        : (entry.activeDigest ?? entry.installedDigest ?? "absent-optional");
  }
  return out;
}

function withSha256(digest: string): string {
  return digest.startsWith("sha256:") ? digest : `sha256:${digest}`;
}

export interface HostRolloutEligibilityResult {
  readonly ok: boolean;
  readonly code?:
    | "version-incompatible"
    | "revoked-artifact"
    | "revocation-stale"
    | "work-stopped"
    | "host-conflict";
  readonly reason?: string;
}

function checkInventoryStatusAndOutage(
  state: ReturnType<RecoveredHubStorage["rolloutState"]>,
  inv: ReturnType<RecoveredHubStorage["rolloutInventory"]>[number] | undefined,
  isNewStart: boolean,
): HostRolloutEligibilityResult | undefined {
  if (inv?.status === "fenced") {
    return {
      ok: false,
      code: "host-conflict",
      reason: "Host is fenced pending switch-outcome reconciliation.",
    };
  }
  if (inv?.status === "revoked") {
    return {
      ok: false,
      code: "revoked-artifact",
      reason: "Host package installation is revoked.",
    };
  }
  if (state.state !== "outage-scheduled" || !isNewStart) return undefined;
  const outageScopes = state.outage?.scopes ?? [];
  const affected =
    outageScopes.length === 0 ||
    inv === undefined ||
    inv.inventory.scopes.some((scope) => outageScopes.includes(scope));
  if (!affected) return undefined;
  return {
    ok: false,
    code: "work-stopped",
    reason: "Admissions are closed for a scheduled incompatible outage.",
  };
}

function checkInventoryRevocationsAndFreshness(
  inv: ReturnType<RecoveredHubStorage["rolloutInventory"]>[number],
  revocations: ReturnType<RecoveredHubStorage["activeRolloutRevocations"]>,
  nowMs: number,
  freshnessBoundMs: number,
): HostRolloutEligibilityResult | undefined {
  if (
    inv.activeManifestDigest &&
    isManifestRevoked(inv.activeManifestDigest, revocations, nowMs)
  ) {
    return {
      ok: false,
      code: "revoked-artifact",
      reason: `Active manifest ${inv.activeManifestDigest} is revoked.`,
    };
  }
  for (const comp of inv.inventory.components) {
    if (
      comp.activeDigest &&
      isComponentDigestRevoked(comp.activeDigest, revocations, nowMs)
    ) {
      return {
        ok: false,
        code: "revoked-artifact",
        reason: `Active component ${comp.component} (${comp.activeDigest}) is revoked.`,
      };
    }
  }
  if (
    inv.revocationCheckedAtMs !== null &&
    nowMs - inv.revocationCheckedAtMs > freshnessBoundMs
  ) {
    return {
      ok: false,
      code: "revocation-stale",
      reason: "Host revocation freshness bound has expired.",
    };
  }
  return undefined;
}

function buildEligibilityTuple(
  components: HostHelloV2Request["payload"]["activeComponents"],
  hubPackageDigest: string,
): HostComponentTuple {
  const dispDigest = componentDigestFromList(components, "dispatcher");
  const harnDigest = componentDigestFromList(components, "harness");
  const plugDigest = componentDigestFromList(components, "plugin");
  const intDigest = componentDigestFromList(components, "integration");
  return {
    hubDigest: hubPackageDigest,
    ...(dispDigest && dispDigest !== "absent-optional"
      ? { dispatcherDigest: dispDigest }
      : {}),
    ...(harnDigest && harnDigest !== "absent-optional"
      ? { harnessDigest: harnDigest }
      : {}),
    ...(plugDigest !== undefined ? { pluginDigest: plugDigest } : {}),
    ...(intDigest !== undefined ? { integrationDigest: intDigest } : {}),
    hostExchangeVersion: 2,
    schemaVersion: HUB_SCHEMA_VERSION,
  };
}

function checkActiveTransitionEligibility(
  transition: ReturnType<RecoveredHubStorage["rolloutTransitions"]>[number],
  inv: ReturnType<RecoveredHubStorage["rolloutInventory"]>[number] | undefined,
  revocations: ReturnType<RecoveredHubStorage["activeRolloutRevocations"]>,
  nowMs: number,
  options: {
    readonly estimatedJobDurationMs?: number;
    readonly hubPackageDigest?: string;
    readonly isNewStart?: boolean;
  },
): HostRolloutEligibilityResult {
  if (isTransitionRevoked(transition.transitionId, revocations, nowMs)) {
    return {
      ok: false,
      code: "revoked-artifact",
      reason: `Active transition ${transition.transitionId} is revoked.`,
    };
  }
  const isOldHost =
    inv !== undefined &&
    inv.activeManifestDigest !== null &&
    inv.activeManifestDigest !== transition.targetManifestDigest;
  if (isOldHost && nowMs >= transition.expiresAtMs) {
    return {
      ok: false,
      code: "version-incompatible",
      reason:
        "Transition overlap window has expired; old host must upgrade to a verified successor.",
    };
  }
  if (
    isOldHost &&
    options.isNewStart &&
    options.estimatedJobDurationMs !== undefined &&
    nowMs + options.estimatedJobDurationMs > transition.expiresAtMs
  ) {
    return {
      ok: false,
      code: "version-incompatible",
      reason:
        "Job cannot complete before the rolling transition overlap window ends.",
    };
  }
  if (!inv || !options.hubPackageDigest || transition.kind !== "rolling") {
    return { ok: true };
  }
  const tuple = buildEligibilityTuple(
    inv.inventory.components,
    options.hubPackageDigest,
  );
  const checked = evaluateHostCombination(
    transition.signed.transition,
    tuple,
    revocations,
    nowMs,
  );
  if (checked.ok) return { ok: true };
  return {
    ok: false,
    code:
      checked.code === "revoked-artifact"
        ? "revoked-artifact"
        : "version-incompatible",
    reason: checked.reason,
  };
}

/** Re-checks current rollout membership, revocations, overlap expiry, fencing,
 * and scheduled outages for a host at every claim, renewal, and protected write.
 * A previous successful handshake NEVER extends authorization. */
export function checkHostRolloutEligibility(
  hub: Pick<
    RecoveredHubStorage,
    | "rolloutState"
    | "rolloutTransitions"
    | "rolloutInventory"
    | "activeRolloutRevocations"
  >,
  hostId: string,
  nowMs: number,
  options: {
    /** For new claims/starts: minimum remaining overlap needed for the job to finish. */
    readonly estimatedJobDurationMs?: number;
    readonly revocationFreshnessBoundMs?: number;
    readonly hubPackageDigest?: string;
    readonly isNewStart?: boolean;
  } = {},
): HostRolloutEligibilityResult {
  const state = hub.rolloutState();
  const inv = hub
    .rolloutInventory()
    .find((entry) => entry.installationId === hostId);
  const statusProblem = checkInventoryStatusAndOutage(
    state,
    inv,
    options.isNewStart ?? true,
  );
  if (statusProblem) return statusProblem;

  const revocations = hub.activeRolloutRevocations();
  if (inv) {
    const revProblem = checkInventoryRevocationsAndFreshness(
      inv,
      revocations,
      nowMs,
      options.revocationFreshnessBoundMs ?? DEFAULT_REVOCATION_FRESHNESS_MS,
    );
    if (revProblem) return revProblem;
  }

  if (!state.activeTransitionId) return { ok: true };
  const transition = hub
    .rolloutTransitions()
    .find((t) => t.transitionId === state.activeTransitionId);
  if (!transition) return { ok: true };
  return checkActiveTransitionEligibility(
    transition,
    inv,
    revocations,
    nowMs,
    options,
  );
}

type LiveEnrollment = NonNullable<
  ReturnType<RecoveredHubStorage["findCredential"]>
>["enrollment"];

function resolveLiveHostCaller(
  hub: RecoveredHubStorage,
  request: HubRequest,
): {
  readonly credentialId: string;
  readonly incarnation: string;
  readonly enrollment: LiveEnrollment;
} {
  const { credentialId, incarnation } = enrolledCaller(request);
  const found = hub.findCredential(credentialId);
  if (!found?.live) throw new RequestRefusal("credential-revoked");
  return { credentialId, incarnation, enrollment: found.enrollment };
}

function assertHelloScopeAndRevocations(
  payload: HostHelloV2Request["payload"],
  enrollment: LiveEnrollment,
  revocations: ReturnType<RecoveredHubStorage["activeRolloutRevocations"]>,
  nowMs: number,
  freshnessBoundMs: number,
): void {
  if (!payload.protocolVersions.includes(2)) {
    throw new RequestRefusal("version-incompatible");
  }
  const outsideScope =
    payload.hostMode !== enrollment.role ||
    (payload.hostKind !== undefined &&
      payload.hostKind !== enrollment.hostKind) ||
    (payload.totalSlots !== undefined &&
      payload.totalSlots > enrollment.totalSlots) ||
    (payload.ownerEligible && !enrollment.ownerEligible);
  if (outsideScope) throw new RequestRefusal("outside-scope");

  const manifestOrPkgRevoked =
    isManifestRevoked(payload.activeManifestDigest, revocations, nowMs) ||
    isComponentDigestRevoked(payload.packageDigest, revocations, nowMs);
  if (manifestOrPkgRevoked) throw new RequestRefusal("revoked-artifact");

  for (const comp of payload.activeComponents) {
    if (
      comp.activeDigest &&
      isComponentDigestRevoked(comp.activeDigest, revocations, nowMs)
    ) {
      throw new RequestRefusal("revoked-artifact");
    }
  }
  if (
    payload.revocationCheckedAtMs !== undefined &&
    nowMs - payload.revocationCheckedAtMs > freshnessBoundMs
  ) {
    throw new RequestRefusal("revocation-stale");
  }
}

interface ResolvedHelloComponents {
  readonly dispatcherDigest: StepComponentValue;
  readonly harnessDigest: StepComponentValue;
  readonly pluginDigest: StepComponentValue | undefined;
  readonly integrationDigest: StepComponentValue | undefined;
  readonly toolPlugins:
    | Readonly<Record<string, StepComponentValue>>
    | undefined;
}

function extractHelloComponents(
  payload: HostHelloV2Request["payload"],
): ResolvedHelloComponents {
  return {
    dispatcherDigest:
      componentDigestFromList(payload.activeComponents, "dispatcher") ??
      payload.packageDigest,
    harnessDigest:
      componentDigestFromList(payload.activeComponents, "harness") ??
      payload.packageDigest,
    pluginDigest: componentDigestFromList(payload.activeComponents, "plugin"),
    integrationDigest: componentDigestFromList(
      payload.activeComponents,
      "integration",
    ),
    toolPlugins: toolPluginsFromList(payload.activeComponents),
  };
}

function buildHelloComponentTuple(
  hubPackageDigest: string,
  frontPackageDigest: StepComponentValue | undefined,
  components: ResolvedHelloComponents,
  schemaVersion: number,
): HostComponentTuple {
  return {
    hubDigest: withSha256(hubPackageDigest),
    ...(frontPackageDigest !== undefined
      ? { frontDigest: frontPackageDigest }
      : {}),
    ...(components.dispatcherDigest !== "absent-optional"
      ? { dispatcherDigest: components.dispatcherDigest }
      : {}),
    ...(components.harnessDigest !== "absent-optional"
      ? { harnessDigest: components.harnessDigest }
      : {}),
    ...(components.pluginDigest !== undefined
      ? { pluginDigest: components.pluginDigest }
      : {}),
    ...(components.integrationDigest !== undefined
      ? { integrationDigest: components.integrationDigest }
      : {}),
    ...(components.toolPlugins ? { toolPlugins: components.toolPlugins } : {}),
    hostExchangeVersion: 2,
    schemaVersion,
  };
}

function verifyHelloAgainstSingleManifest(
  hub: RecoveredHubStorage,
  instanceManifestDigest: string,
  payload: HostHelloV2Request["payload"],
  defaultExpiryMs: number,
): { readonly verifiedStep: string; readonly selectionExpiry: number } {
  const expectedManifest = withSha256(instanceManifestDigest);
  if (payload.activeManifestDigest !== expectedManifest) {
    throw new RequestRefusal("version-incompatible");
  }
  const manifestRecord = hub
    .rolloutManifests()
    .find((m) => m.manifestDigest === expectedManifest);
  if (manifestRecord) {
    const allowedDigests = new Set(
      manifestRecord.signed.manifest.components.map((c) => c.digest),
    );
    const hasDisallowed = payload.activeComponents.some(
      (comp) =>
        comp.status !== "absent-optional" &&
        comp.activeDigest !== undefined &&
        !allowedDigests.has(comp.activeDigest),
    );
    if (hasDisallowed) throw new RequestRefusal("version-incompatible");
  }
  return { verifiedStep: "baseline", selectionExpiry: defaultExpiryMs };
}

function verifyHelloStepAgainstManifestOrTransition(input: {
  readonly hub: RecoveredHubStorage;
  readonly instanceManifestDigest: string;
  readonly hubPackageDigest: string;
  readonly frontPackageDigest?: StepComponentValue;
  readonly payload: HostHelloV2Request["payload"];
  readonly components: ResolvedHelloComponents;
  readonly transitionRecord:
    | ReturnType<RecoveredHubStorage["rolloutTransition"]>
    | undefined;
  readonly revocations: ReturnType<
    RecoveredHubStorage["activeRolloutRevocations"]
  >;
  readonly nowMs: number;
  readonly defaultExpiryMs: number;
}): { readonly verifiedStep: string; readonly selectionExpiry: number } {
  const { payload, components, transitionRecord, revocations, nowMs } = input;
  if (!transitionRecord) {
    return verifyHelloAgainstSingleManifest(
      input.hub,
      input.instanceManifestDigest,
      payload,
      input.defaultExpiryMs,
    );
  }
  const transition = transitionRecord.signed.transition;
  const tuple = buildHelloComponentTuple(
    input.hubPackageDigest,
    input.frontPackageDigest,
    components,
    payload.schemaVersion ?? HUB_SCHEMA_VERSION,
  );
  const combo = evaluateHostCombination(transition, tuple, revocations, nowMs);
  if (!combo.ok) {
    throw new RequestRefusal(
      combo.code === "revoked-artifact"
        ? "revoked-artifact"
        : "version-incompatible",
      undefined,
      undefined,
      combo.reason,
    );
  }
  return {
    verifiedStep: combo.value.step,
    selectionExpiry: Math.min(input.defaultExpiryMs, transition.expiresAtMs),
  };
}

function buildHelloInventoryRecord(input: {
  readonly enrollment: LiveEnrollment;
  readonly incarnation: string;
  readonly payload: HostHelloV2Request["payload"];
  readonly nowMs: number;
  readonly rolloutGeneration: number;
  readonly transitionId: string | null;
  readonly verifiedStep: string;
}): InstallationInventory {
  const {
    enrollment,
    incarnation,
    payload,
    nowMs,
    transitionId,
    verifiedStep,
  } = input;
  return {
    installationId: enrollment.hostId,
    label: enrollment.label,
    hostId: enrollment.hostId,
    incarnation,
    role: enrollment.role,
    platform: payload.platform,
    scopes: [...enrollment.scope.repositories],
    status: payload.draining ? "draining" : "active",
    components: payload.activeComponents,
    outstandingJobs: payload.outstandingJobs,
    drainingJobs: payload.drainingJobs,
    lastContactAtMs: nowMs,
    lastCheckAtMs: nowMs,
    activeManifestDigest: payload.activeManifestDigest,
    ...(payload.stagedManifestDigest
      ? { stagedManifestDigest: payload.stagedManifestDigest }
      : {}),
    ...(transitionId ? { activeTransitionId: transitionId } : {}),
    currentStep: verifiedStep,
    rolloutGeneration: input.rolloutGeneration,
    ...(payload.revocationCheckedAtMs !== undefined
      ? { revocationCheckedAtMs: payload.revocationCheckedAtMs }
      : {}),
    ...(payload.schemaVersion !== undefined
      ? { schemaVersion: payload.schemaVersion }
      : {}),
  };
}

function buildVerifiedSelectionBody(input: {
  readonly instanceId: string;
  readonly hostId: string;
  readonly incarnation: string;
  readonly rolloutGeneration: number;
  readonly payload: HostHelloV2Request["payload"];
  readonly components: ResolvedHelloComponents;
  readonly nowMs: number;
  readonly selectionExpiry: number;
  readonly transitionId: string | null;
  readonly verifiedStep: string;
}): VerifiedSelectionBody {
  const { payload, components, transitionId, verifiedStep } = input;
  return {
    instanceId: input.instanceId,
    hostId: input.hostId,
    incarnation: input.incarnation,
    rolloutGeneration: input.rolloutGeneration,
    manifestDigest: payload.activeManifestDigest,
    dispatcherDigest:
      components.dispatcherDigest === "absent-optional"
        ? payload.packageDigest
        : components.dispatcherDigest,
    harnessDigest:
      components.harnessDigest === "absent-optional"
        ? payload.packageDigest
        : components.harnessDigest,
    issuedAtMs: input.nowMs,
    expiresAtMs: input.selectionExpiry,
    ...(transitionId ? { transitionId } : {}),
    step: verifiedStep,
    ...(components.pluginDigest && components.pluginDigest !== "absent-optional"
      ? { pluginDigest: components.pluginDigest }
      : {}),
    ...(components.integrationDigest &&
    components.integrationDigest !== "absent-optional"
      ? { integrationDigest: components.integrationDigest }
      : {}),
  };
}

function findActiveReservationForHost(
  hub: RecoveredHubStorage,
  hostId: string,
) {
  return hub
    .rolloutReservations()
    .filter((r) => r.status === "active" || r.status === "fenced")
    .flatMap((r) =>
      r.hosts
        .filter((h) => h.hostId === hostId)
        .map((h) => ({ reservation: r, host: h })),
    )[0];
}

/** Creates the Hub HTTP handlers for `host.hello` v2, single-use switch
 * permissions, and switch outcome reporting/reconciliation. */
export function rolloutHostHandlers(
  context: RolloutHostContext,
): Required<Pick<HubHandlers, "host">> {
  const { hub, instance, now, hubSigningKey, hubPackageDigest } = context;
  const selectionTtlMs = context.selectionTtlMs ?? DEFAULT_SELECTION_TTL_MS;
  const freshnessBoundMs =
    context.revocationFreshnessBoundMs ?? DEFAULT_REVOCATION_FRESHNESS_MS;

  return {
    host: {
      async "host.hello.v2"(request): Promise<HubReply> {
        const parsed = HOST_HELLO_V2_REQUEST_SHAPE(
          request.message,
          "host.hello",
        );
        if (!parsed.ok) throw new RequestRefusal("invalid-request");
        const message: HostHelloV2Request = parsed.value;
        const { credentialId, incarnation, enrollment } = resolveLiveHostCaller(
          hub,
          request,
        );
        const { payload } = message;
        const nowMs = now();
        const revocations = hub.activeRolloutRevocations();

        assertHelloScopeAndRevocations(
          payload,
          enrollment,
          revocations,
          nowMs,
          freshnessBoundMs,
        );

        const state = hub.rolloutState();
        const transitionId = payload.transitionId ?? state.activeTransitionId;
        const transitionRecord = transitionId
          ? hub.rolloutTransition(transitionId)
          : undefined;
        const activeHostReservation = findActiveReservationForHost(
          hub,
          enrollment.hostId,
        );
        const components = extractHelloComponents(payload);
        const { verifiedStep, selectionExpiry } =
          verifyHelloStepAgainstManifestOrTransition({
            hub,
            instanceManifestDigest: instance.manifestDigest,
            hubPackageDigest,
            ...(context.frontPackageDigest !== undefined
              ? { frontPackageDigest: context.frontPackageDigest }
              : {}),
            payload,
            components,
            transitionRecord,
            revocations,
            nowMs,
            defaultExpiryMs: Math.min(
              enrollment.grantExpiresAtMs,
              nowMs + selectionTtlMs,
            ),
          });

        const moved = accepted(
          await hub.advanceIncarnation(
            credentialId,
            incarnation,
            payload.previousIncarnation,
          ),
        );
        accepted(await hub.propagateGrant(enrollment.hostId));

        if (activeHostReservation?.host.status === "fenced") {
          accepted(
            await hub.reconcileFencedHost({
              hostId: enrollment.hostId,
              activeManifestDigest: payload.activeManifestDigest,
              verifiedStep,
              actor: enrollment.hostId,
            }),
          );
        }

        accepted(
          await hub.upsertRolloutInventory(
            buildHelloInventoryRecord({
              enrollment,
              incarnation,
              payload,
              nowMs,
              rolloutGeneration: state.rolloutGeneration,
              transitionId,
              verifiedStep,
            }),
          ),
        );

        const verifiedSelection = signVerifiedSelection(
          buildVerifiedSelectionBody({
            instanceId: instance.instanceId,
            hostId: enrollment.hostId,
            incarnation,
            rolloutGeneration: state.rolloutGeneration,
            payload,
            components,
            nowMs,
            selectionExpiry,
            transitionId,
            verifiedStep,
          }),
          hubSigningKey,
        );
        const { active: quarantineActive, endsAtMs: quarantineEndsAtMs } =
          hub.quarantine();
        const revocationFloorSequence = hub
          .rolloutRevocations()
          .reduce((max, r) => Math.max(max, r.sequence), 0);
        const fencedIncarnation =
          "fencedIncarnation" in moved ? moved.fencedIncarnation : undefined;

        return {
          status: 200,
          message: {
            kind: "host.hello",
            v: 2,
            id: randomUUID(),
            replyTo: message.id,
            payload: {
              instanceId: instance.instanceId,
              hostId: enrollment.hostId,
              incarnation,
              ...(fencedIncarnation ? { fencedIncarnation } : {}),
              grantRevision: moved.enrollment.grantRevision,
              grantExpiresAtMs: moved.enrollment.grantExpiresAtMs,
              authorityGeneration: instance.generation,
              recoveryEpoch: hub.fence.recoveryEpoch,
              quarantineActive,
              ...(quarantineEndsAtMs != null ? { quarantineEndsAtMs } : {}),
              rolloutGeneration: state.rolloutGeneration,
              manifestDigest: withSha256(instance.manifestDigest),
              verifiedSelection,
              revocationFloorSequence,
              revocationFreshnessAtMs: nowMs,
              serverTimeMs: nowMs,
              ...(transitionId ? { activeTransitionId: transitionId } : {}),
              activeStep: verifiedStep,
              ...(activeHostReservation
                ? {
                    reservedStep: activeHostReservation.host.toStep,
                    reservationId:
                      activeHostReservation.reservation.reservationId,
                  }
                : {}),
            },
          },
        };
      },

      async "rollout.switch-permission"(request): Promise<HubReply> {
        const parsed = SWITCH_PERMISSION_REQUEST_SHAPE(
          request.message,
          "rollout.switch-permission",
        );
        if (!parsed.ok) throw new RequestRefusal("invalid-request");
        const message: SwitchPermissionRequest = parsed.value;
        const { incarnation, enrollment } = resolveLiveHostCaller(hub, request);
        const result = accepted(
          await hub.acquireSwitchPermission({
            instanceId: instance.instanceId,
            reservationId: message.payload.reservationId,
            hostId: enrollment.hostId,
            incarnation,
            expectedRolloutGeneration:
              message.payload.expectedRolloutGeneration,
            expectedLocalPinDigest: message.payload.expectedLocalPinDigest,
            hubSigningKey,
          }),
        );
        return {
          status: 200,
          message: {
            kind: "rollout.switch-permission",
            v: 1,
            id: randomUUID(),
            replyTo: message.id,
            payload: {
              permission: result.permission,
              rolloutGeneration: result.rolloutGeneration,
              serverTimeMs: now(),
            },
          },
        };
      },

      async "rollout.switch-outcome"(request): Promise<HubReply> {
        const parsed = SWITCH_OUTCOME_REQUEST_SHAPE(
          request.message,
          "rollout.switch-outcome",
        );
        if (!parsed.ok) throw new RequestRefusal("invalid-request");
        const message: SwitchOutcomeRequest = parsed.value;
        const { enrollment } = resolveLiveHostCaller(hub, request);
        const result = accepted(
          await hub.settleSwitchOutcome({
            permissionId: message.payload.permissionId,
            hostId: enrollment.hostId,
            outcome: message.payload.outcome,
            activeManifestDigest: message.payload.activeManifestDigest,
            ready: message.payload.ready,
            ...(message.payload.reason
              ? { reason: message.payload.reason }
              : {}),
          }),
        );
        return {
          status: 200,
          message: {
            kind: "rollout.switch-outcome",
            v: 1,
            id: randomUUID(),
            replyTo: message.id,
            payload: {
              settled: result.settled,
              rolloutGeneration: result.rolloutGeneration,
              hostStatus: result.hostStatus,
              serverTimeMs: now(),
            },
          },
        };
      },
    },
  };
}
