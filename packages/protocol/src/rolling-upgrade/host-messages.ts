// Scope: host-side rolling-upgrade wire messages (`host.hello` v2, switch
// permissions, switch outcomes) and Hub-signed VerifiedSelection / SwitchPermission
// tokens. Separated from viewer messages so browser bundles never hold host routes.
import type { KeyObject } from "node:crypto";
import {
  signArtifact,
  type TrustedRoot,
  verifyArtifactSignature,
} from "./canonical.ts";
import {
  COMPONENT_STATE_SHAPE,
  SIGNATURE_SHAPE,
  SWITCH_PERMISSION_SCHEMA,
  VERIFIED_SELECTION_SCHEMA,
} from "./schemas.ts";
import {
  bool,
  boundedString,
  closed,
  DIGEST_PATTERN,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  oneOf,
  type ReadShape,
  recordOf,
  safeInt,
  text,
} from "./shape.ts";

export const HOST_HELLO_V2_PATH = "/v1/hello";
export const SWITCH_PERMISSION_PATH = "/v1/rollout/switch-permission";
export const SWITCH_OUTCOME_PATH = "/v1/rollout/switch-outcome";

const digest = text(DIGEST_PATTERN);
const idToken = text(IDENTIFIER_PATTERN);
const stepName = text(/^[a-z][a-z0-9-]{0,63}$/);
const platformName = text(/^[a-z][a-z0-9-]{1,31}$/);

export const VERIFIED_SELECTION_BODY_SHAPE = closed(
  {
    instanceId: idToken,
    hostId: idToken,
    incarnation: idToken,
    rolloutGeneration: safeInt(0),
    manifestDigest: digest,
    dispatcherDigest: digest,
    harnessDigest: digest,
    issuedAtMs: safeInt(1),
    expiresAtMs: safeInt(1),
  },
  {
    transitionId: idToken,
    step: stepName,
    publisherDigest: digest,
    integrationDigest: digest,
    pluginDigest: digest,
    toolPlugins: recordOf(/^[a-z][a-z0-9-]{0,31}$/, digest, 16),
  },
);
export type VerifiedSelectionBody = ReadShape<
  typeof VERIFIED_SELECTION_BODY_SHAPE
>;

export const VERIFIED_SELECTION_SHAPE = closed({
  schema: literal(VERIFIED_SELECTION_SCHEMA),
  selection: VERIFIED_SELECTION_BODY_SHAPE,
  signature: SIGNATURE_SHAPE,
});
export type VerifiedSelection = ReadShape<typeof VERIFIED_SELECTION_SHAPE>;

export const SWITCH_PERMISSION_BODY_SHAPE = closed(
  {
    permissionId: idToken,
    reservationId: idToken,
    instanceId: idToken,
    hostId: idToken,
    incarnation: idToken,
    rolloutGeneration: safeInt(1),
    transitionId: idToken,
    fromStep: stepName,
    toStep: stepName,
    targetManifestDigest: digest,
    selectedDigests: recordOf(/^[a-z][a-z0-9-]{0,31}$/, digest, 16),
    retainedPredecessorDigests: recordOf(/^[a-z][a-z0-9-]{0,31}$/, digest, 16),
    expectedLocalPinDigest: digest,
    issuedAtMs: safeInt(1),
    expiresAtMs: safeInt(1),
  },
  {
    requiresDrain: bool,
  },
);
export type SwitchPermissionBody = ReadShape<
  typeof SWITCH_PERMISSION_BODY_SHAPE
>;

export const SWITCH_PERMISSION_SHAPE = closed({
  schema: literal(SWITCH_PERMISSION_SCHEMA),
  permission: SWITCH_PERMISSION_BODY_SHAPE,
  signature: SIGNATURE_SHAPE,
});
export type SwitchPermission = ReadShape<typeof SWITCH_PERMISSION_SHAPE>;

export const HOST_HELLO_V2_REQUEST_SHAPE = closed({
  kind: literal("host.hello"),
  v: literal(2),
  id: idToken,
  payload: closed(
    {
      hostMode: oneOf(["dispatcher", "integration"]),
      platform: platformName,
      packageDigest: digest,
      activeManifestDigest: digest,
      activeComponents: listOf(COMPONENT_STATE_SHAPE, 1, 32),
      protocolVersions: listOf(safeInt(1, 1000), 1, 16),
      capabilities: listOf(boundedString(1, 128), 0, 64),
      ownerEligible: bool,
      outstandingJobs: safeInt(0, 10000),
      drainingJobs: safeInt(0, 10000),
      draining: bool,
    },
    {
      hostKind: oneOf(["personal", "shared"]),
      totalSlots: safeInt(0, 200),
      previousIncarnation: idToken,
      stagedComponents: listOf(COMPONENT_STATE_SHAPE, 0, 32),
      lastVerifiedComponents: listOf(COMPONENT_STATE_SHAPE, 0, 32),
      stagedManifestDigest: digest,
      rolloutGeneration: safeInt(0),
      transitionId: idToken,
      currentStep: stepName,
      revocationCheckedAtMs: safeInt(1),
      schemaVersion: safeInt(1, 10000),
    },
  ),
});
export type HostHelloV2Request = ReadShape<typeof HOST_HELLO_V2_REQUEST_SHAPE>;

export const HOST_HELLO_V2_REPLY_SHAPE = closed(
  {
    kind: literal("host.hello"),
    v: literal(2),
    id: idToken,
    replyTo: idToken,
    payload: closed(
      {
        instanceId: idToken,
        hostId: idToken,
        incarnation: idToken,
        grantRevision: safeInt(1),
        grantExpiresAtMs: safeInt(1),
        authorityGeneration: safeInt(1),
        recoveryEpoch: safeInt(0),
        quarantineActive: bool,
        rolloutGeneration: safeInt(0),
        manifestDigest: digest,
        verifiedSelection: VERIFIED_SELECTION_SHAPE,
        revocationFloorSequence: safeInt(0),
        revocationFreshnessAtMs: safeInt(1),
        serverTimeMs: safeInt(1),
      },
      {
        fencedIncarnation: idToken,
        quarantineEndsAtMs: nullable(safeInt(1)),
        activeTransitionId: nullable(idToken),
        activeStep: nullable(stepName),
        reservedStep: nullable(stepName),
        reservationId: nullable(idToken),
      },
    ),
  },
  {
    meta: closed(
      {},
      {
        traceId: boundedString(1, 128),
      },
    ),
  },
);
export type HostHelloV2Reply = ReadShape<typeof HOST_HELLO_V2_REPLY_SHAPE>;

export const SWITCH_PERMISSION_REQUEST_SHAPE = closed({
  kind: literal("rollout.switch-permission"),
  v: literal(1),
  id: idToken,
  payload: closed({
    reservationId: idToken,
    expectedRolloutGeneration: safeInt(1),
    transitionId: idToken,
    fromStep: stepName,
    toStep: stepName,
    expectedLocalPinDigest: digest,
    drainingComplete: bool,
    activeJobs: safeInt(0, 10000),
  }),
});
export type SwitchPermissionRequest = ReadShape<
  typeof SWITCH_PERMISSION_REQUEST_SHAPE
>;

export const SWITCH_PERMISSION_REPLY_SHAPE = closed({
  kind: literal("rollout.switch-permission"),
  v: literal(1),
  id: idToken,
  replyTo: idToken,
  payload: closed({
    permission: SWITCH_PERMISSION_SHAPE,
    rolloutGeneration: safeInt(1),
    serverTimeMs: safeInt(1),
  }),
});
export type SwitchPermissionReply = ReadShape<
  typeof SWITCH_PERMISSION_REPLY_SHAPE
>;

export const SWITCH_OUTCOME_REQUEST_SHAPE = closed({
  kind: literal("rollout.switch-outcome"),
  v: literal(1),
  id: idToken,
  payload: closed(
    {
      permissionId: idToken,
      reservationId: idToken,
      outcome: oneOf(["switched", "aborted", "reconciled-unchanged", "failed"]),
      activeManifestDigest: digest,
      activeComponents: listOf(COMPONENT_STATE_SHAPE, 1, 32),
      ready: bool,
    },
    {
      reason: boundedString(1, 512),
    },
  ),
});
export type SwitchOutcomeRequest = ReadShape<
  typeof SWITCH_OUTCOME_REQUEST_SHAPE
>;

export const SWITCH_OUTCOME_REPLY_SHAPE = closed({
  kind: literal("rollout.switch-outcome"),
  v: literal(1),
  id: idToken,
  replyTo: idToken,
  payload: closed({
    settled: bool,
    rolloutGeneration: safeInt(0),
    hostStatus: oneOf(["active", "draining", "fenced"]),
    serverTimeMs: safeInt(1),
  }),
});
export type SwitchOutcomeReply = ReadShape<typeof SWITCH_OUTCOME_REPLY_SHAPE>;

export function signVerifiedSelection(
  selection: VerifiedSelectionBody,
  hubPrivateKey: KeyObject | string,
): VerifiedSelection {
  return {
    schema: VERIFIED_SELECTION_SCHEMA,
    selection,
    signature: signArtifact(
      VERIFIED_SELECTION_SCHEMA,
      selection,
      hubPrivateKey,
    ),
  };
}

export function verifyVerifiedSelection(
  input: unknown,
  hubRoots: readonly TrustedRoot[],
  nowMs: number,
):
  | { readonly ok: true; readonly value: VerifiedSelectionBody }
  | { readonly ok: false; readonly code: string; readonly reason: string } {
  const parsed = VERIFIED_SELECTION_SHAPE(input, "verifiedSelection");
  if (!parsed.ok) {
    return {
      ok: false,
      code: "invalid-selection",
      reason: `Verified selection malformed at ${parsed.at}.`,
    };
  }
  const sig = verifyArtifactSignature(
    VERIFIED_SELECTION_SCHEMA,
    parsed.value.selection,
    parsed.value.signature,
    hubRoots,
  );
  if (!sig.ok) return sig;
  if (nowMs >= parsed.value.selection.expiresAtMs) {
    return {
      ok: false,
      code: "selection-expired",
      reason: "Verified selection has expired; perform a fresh host.hello.",
    };
  }
  return { ok: true, value: parsed.value.selection };
}

export function signSwitchPermission(
  permission: SwitchPermissionBody,
  hubPrivateKey: KeyObject | string,
): SwitchPermission {
  return {
    schema: SWITCH_PERMISSION_SCHEMA,
    permission,
    signature: signArtifact(
      SWITCH_PERMISSION_SCHEMA,
      permission,
      hubPrivateKey,
    ),
  };
}

export function verifySwitchPermission(
  input: unknown,
  hubRoots: readonly TrustedRoot[],
  nowMs: number,
):
  | { readonly ok: true; readonly value: SwitchPermissionBody }
  | { readonly ok: false; readonly code: string; readonly reason: string } {
  const parsed = SWITCH_PERMISSION_SHAPE(input, "switchPermission");
  if (!parsed.ok) {
    return {
      ok: false,
      code: "invalid-permission",
      reason: `Switch permission malformed at ${parsed.at}.`,
    };
  }
  const sig = verifyArtifactSignature(
    SWITCH_PERMISSION_SCHEMA,
    parsed.value.permission,
    parsed.value.signature,
    hubRoots,
  );
  if (!sig.ok) return sig;
  if (nowMs >= parsed.value.permission.expiresAtMs) {
    return {
      ok: false,
      code: "permission-expired",
      reason: "Switch permission expired before local pin replacement.",
    };
  }
  return { ok: true, value: parsed.value.permission };
}
