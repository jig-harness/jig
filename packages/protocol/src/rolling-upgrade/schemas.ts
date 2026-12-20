// Scope: closed schemas for rolling-upgrade manifests, transitions, emergency
// revocations, revocation freshness, component inventories, and rollout records.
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
  SIGNATURE_PATTERN,
  text,
  unionOf,
  VERSION_PATTERN,
} from "./shape.ts";

export const RELEASE_MANIFEST_V2_SCHEMA = "jig-release-manifest/v2";
export const SIGNED_TRANSITION_SCHEMA = "jig-release-transition/v1";
export const SIGNED_REVOCATION_SCHEMA = "jig-release-revocation/v1";
export const REVOCATION_FRESHNESS_SCHEMA = "jig-revocation-freshness/v1";
export const VERIFIED_SELECTION_SCHEMA = "jig-verified-selection/v1";
export const SWITCH_PERMISSION_SCHEMA = "jig-switch-permission/v1";

/** Every package component tracked across a Hub deployment. */
export const COMPONENT_NAMES = [
  "hub",
  "app",
  "front",
  "integration",
  "dispatcher",
  "harness",
  "plugin",
] as const;
export type ComponentName = (typeof COMPONENT_NAMES)[number];

/** Release lines defined by ADR-0004 and design/hub-rolling-upgrades.md. */
export const RELEASE_LINES = ["hub-v", "harness-v", "v"] as const;
export type ReleaseLine = (typeof RELEASE_LINES)[number];

export const STORAGE_ENGINES = ["sqlite", "postgres"] as const;
export type StorageEngine = (typeof STORAGE_ENGINES)[number];

export const COMPONENT_RELEASE_LINE: Readonly<
  Record<ComponentName, ReleaseLine>
> = {
  hub: "hub-v",
  app: "hub-v",
  front: "hub-v",
  integration: "hub-v",
  dispatcher: "hub-v",
  harness: "harness-v",
  plugin: "v",
};

const digest = text(DIGEST_PATTERN);
const version = text(VERSION_PATTERN);
const idToken = text(IDENTIFIER_PATTERN);
const platformName = text(/^[a-z][a-z0-9-]{1,31}$/);
const opName = text(/^[a-z][a-z0-9._-]{0,63}$/);
const stepName = text(/^[a-z][a-z0-9-]{0,63}$/);
const toolId = text(/^[a-z][a-z0-9-]{0,31}$/);

export const SIGNATURE_SHAPE = closed({
  algorithm: literal("ed25519"),
  keyId: digest,
  value: text(SIGNATURE_PATTERN),
});

export const INTERFACE_VERSIONS_SHAPE = recordOf(
  /^[a-z][a-z0-9._-]{0,63}$/,
  safeInt(1, 1000),
  128,
);

export const COMPONENT_MANIFEST_ENTRY_SHAPE = closed(
  {
    component: oneOf(COMPONENT_NAMES),
    releaseLine: oneOf(RELEASE_LINES),
    version,
    digest,
    protocolContractDigest: digest,
    interfaceVersions: INTERFACE_VERSIONS_SHAPE,
    optional: bool,
  },
  {
    platform: platformName,
    toolId,
    schemaVersion: safeInt(1, 10000),
    requiresOperations: listOf(opName, 0, 64),
  },
);
export type ComponentManifestEntry = ReadShape<
  typeof COMPONENT_MANIFEST_ENTRY_SHAPE
>;

export const EXCLUDED_DEPENDENCY_SHAPE = closed({
  name: boundedString(1, 128),
  kind: oneOf(["reverse-proxy", "private-network-front", "external-service"]),
  identityContractTested: bool,
  tlsTermination: bool,
  frontHeaders: bool,
  trustedClientAddress: bool,
});
export type ExcludedDependency = ReadShape<typeof EXCLUDED_DEPENDENCY_SHAPE>;

export const RELEASE_MANIFEST_V2_BODY_SHAPE = closed({
  sequence: safeInt(1),
  manifestId: idToken,
  issuedAtMs: safeInt(1),
  protocolContractDigest: digest,
  schemaVersion: safeInt(1, 10000),
  viewerExchangeVersions: listOf(safeInt(1, 1000), 1, 16),
  hostExchangeVersions: listOf(safeInt(1, 1000), 1, 16),
  platforms: listOf(platformName, 1, 16),
  components: listOf(COMPONENT_MANIFEST_ENTRY_SHAPE, 1, 64),
  excludedDependencies: listOf(EXCLUDED_DEPENDENCY_SHAPE, 0, 16),
});
export type ReleaseManifestV2 = ReadShape<
  typeof RELEASE_MANIFEST_V2_BODY_SHAPE
>;

export const SIGNED_RELEASE_MANIFEST_V2_SHAPE = closed({
  schema: literal(RELEASE_MANIFEST_V2_SCHEMA),
  manifest: RELEASE_MANIFEST_V2_BODY_SHAPE,
  signature: SIGNATURE_SHAPE,
});
export type SignedReleaseManifestV2 = ReadShape<
  typeof SIGNED_RELEASE_MANIFEST_V2_SHAPE
>;

/** A component digest requirement inside an allowed intermediate step. */
export const STEP_COMPONENT_VALUE_SHAPE = unionOf(
  literal("absent-optional"),
  digest,
);
export type StepComponentValue = ReadShape<typeof STEP_COMPONENT_VALUE_SHAPE>;

export const TRANSITION_STEP_STATE_SHAPE = closed(
  {
    step: stepName,
    description: boundedString(1, 256),
    hub: digest,
    front: STEP_COMPONENT_VALUE_SHAPE,
    app: digest,
    integration: STEP_COMPONENT_VALUE_SHAPE,
    dispatcher: digest,
    harness: digest,
    plugin: STEP_COMPONENT_VALUE_SHAPE,
    testedBrowserExchangeVersions: listOf(safeInt(1, 1000), 1, 16),
    testedBrowserOperationVersions: INTERFACE_VERSIONS_SHAPE,
    allowedHostExchangeVersions: listOf(safeInt(1, 1000), 1, 16),
    allowedSchemaVersions: listOf(safeInt(1, 10000), 1, 16),
  },
  {
    toolPlugins: recordOf(
      /^[a-z][a-z0-9-]{0,31}$/,
      STEP_COMPONENT_VALUE_SHAPE,
      16,
    ),
    /** Additional tested host-side variants (e.g., simultaneous old & new hosts). */
    allowedHostDigests: listOf(
      closed({
        dispatcher: digest,
        harness: digest,
        plugin: STEP_COMPONENT_VALUE_SHAPE,
        integration: STEP_COMPONENT_VALUE_SHAPE,
      }),
      0,
      32,
    ),
  },
);
export type TransitionStepState = ReadShape<typeof TRANSITION_STEP_STATE_SHAPE>;

export const TRANSITION_EDGE_SHAPE = closed({
  fromStep: stepName,
  toStep: stepName,
  direction: oneOf(["forward", "reverse"]),
  requiresDrain: bool,
  requiresHubHandover: bool,
  dualDirectionReadable: bool,
  testedAgainstTargetState: bool,
});
export type TransitionEdge = ReadShape<typeof TRANSITION_EDGE_SHAPE>;

export const TRANSITION_EVIDENCE_SHAPE = closed({
  matrixRowsExercised: listOf(stepName, 1, 64),
  simultaneousOldNewHosts: bool,
  cachedAppsAgainstLaterRows: bool,
  directClientsTested: bool,
  separateToolsTested: bool,
  absentOptionalVariants: listOf(oneOf(COMPONENT_NAMES), 0, 16),
  engines: listOf(oneOf(STORAGE_ENGINES), 1, 4),
  platforms: listOf(platformName, 1, 16),
  reverseStepsTestedAgainstTargetState: bool,
  operatorRaceTested: bool,
  offlinePinChangeTested: bool,
  sharedHarnessMidAttemptTested: bool,
  binarySubstitutionRejected: bool,
  expiredSessionReplayRejected: bool,
  excludedDependencies: listOf(EXCLUDED_DEPENDENCY_SHAPE, 0, 16),
  generatedAtMs: safeInt(1),
});
export type TransitionEvidence = ReadShape<typeof TRANSITION_EVIDENCE_SHAPE>;

export const RECOVERY_PATH_SHAPE = closed(
  {
    kind: oneOf(["reverse-transition", "repair-forward", "verified-restore"]),
    description: boundedString(1, 256),
  },
  {
    targetManifestDigest: digest,
    fromStep: stepName,
    toStep: stepName,
    transitionId: idToken,
  },
);
export type PermittedRecoveryPath = ReadShape<typeof RECOVERY_PATH_SHAPE>;

export const SIGNED_TRANSITION_BODY_SHAPE = closed(
  {
    transitionId: idToken,
    sequence: safeInt(1),
    kind: oneOf(["rolling", "paused-incompatible"]),
    sourceManifestDigest: digest,
    targetManifestDigest: digest,
    steps: listOf(TRANSITION_STEP_STATE_SHAPE, 1, 64),
    allowedSteps: listOf(TRANSITION_EDGE_SHAPE, 1, 128),
    operations: INTERFACE_VERSIONS_SHAPE,
    storageFormats: listOf(safeInt(1, 10000), 1, 16),
    platforms: listOf(platformName, 1, 16),
    testEvidence: TRANSITION_EVIDENCE_SHAPE,
    issuedAtMs: safeInt(1),
    expiresAtMs: safeInt(1),
    permittedRecoveryPaths: listOf(RECOVERY_PATH_SHAPE, 1, 16),
  },
  {
    predecessorTransitionId: idToken,
    /** Required minimum overlap budget (ms), e.g., 7 days = 604_800_000. */
    overlapLimitMs: safeInt(1),
  },
);
export type TransitionBody = ReadShape<typeof SIGNED_TRANSITION_BODY_SHAPE>;

export const SIGNED_TRANSITION_SHAPE = closed({
  schema: literal(SIGNED_TRANSITION_SCHEMA),
  transition: SIGNED_TRANSITION_BODY_SHAPE,
  signature: SIGNATURE_SHAPE,
});
export type SignedTransition = ReadShape<typeof SIGNED_TRANSITION_SHAPE>;

export const SIGNED_REVOCATION_BODY_SHAPE = closed({
  revocationId: idToken,
  sequence: safeInt(1),
  revokedManifestDigests: listOf(digest, 0, 128),
  revokedComponentDigests: listOf(digest, 0, 256),
  revokedTransitionIds: listOf(idToken, 0, 128),
  revokedRecoveryTargets: listOf(digest, 0, 128),
  reason: boundedString(1, 512),
  issuedAtMs: safeInt(1),
  effectiveAtMs: safeInt(1),
});
export type RevocationBody = ReadShape<typeof SIGNED_REVOCATION_BODY_SHAPE>;

export const SIGNED_REVOCATION_SHAPE = closed({
  schema: literal(SIGNED_REVOCATION_SCHEMA),
  revocation: SIGNED_REVOCATION_BODY_SHAPE,
  signature: SIGNATURE_SHAPE,
});
export type SignedRevocation = ReadShape<typeof SIGNED_REVOCATION_SHAPE>;

export const REVOCATION_FRESHNESS_BODY_SHAPE = closed({
  checkedAtMs: safeInt(1),
  highestRevocationSequence: safeInt(0),
  activeRevocationIds: listOf(idToken, 0, 256),
  expiresAtMs: safeInt(1),
});
export type RevocationFreshnessBody = ReadShape<
  typeof REVOCATION_FRESHNESS_BODY_SHAPE
>;

export const SIGNED_REVOCATION_FRESHNESS_SHAPE = closed({
  schema: literal(REVOCATION_FRESHNESS_SCHEMA),
  freshness: REVOCATION_FRESHNESS_BODY_SHAPE,
  signature: SIGNATURE_SHAPE,
});
export type SignedRevocationFreshness = ReadShape<
  typeof SIGNED_REVOCATION_FRESHNESS_SHAPE
>;

export const COMPONENT_STATE_SHAPE = closed(
  {
    component: oneOf(COMPONENT_NAMES),
    releaseLine: oneOf(RELEASE_LINES),
    status: oneOf([
      "active",
      "absent-optional",
      "unreachable",
      "draining",
      "fenced",
      "revoked",
    ]),
    interfaceVersions: INTERFACE_VERSIONS_SHAPE,
  },
  {
    installedVersion: version,
    installedDigest: digest,
    installedManifestDigest: digest,
    activeVersion: version,
    activeDigest: digest,
    activeManifestDigest: digest,
    stagedVersion: version,
    stagedDigest: digest,
    stagedManifestDigest: digest,
    lastVerifiedVersion: version,
    lastVerifiedDigest: digest,
    lastVerifiedAtMs: safeInt(1),
    schemaVersion: safeInt(1, 10000),
    protocolContractDigest: digest,
    toolId,
  },
);
export type ComponentInventoryState = ReadShape<typeof COMPONENT_STATE_SHAPE>;

export const INSTALLATION_INVENTORY_SHAPE = closed(
  {
    installationId: idToken,
    role: oneOf(["hub", "dispatcher", "integration", "front", "local-harness"]),
    platform: platformName,
    scopes: listOf(boundedString(1, 128), 0, 128),
    status: oneOf(["active", "draining", "unreachable", "fenced", "revoked"]),
    components: listOf(COMPONENT_STATE_SHAPE, 1, 32),
    outstandingJobs: safeInt(0, 10000),
    drainingJobs: safeInt(0, 10000),
    lastContactAtMs: safeInt(1),
  },
  {
    label: boundedString(1, 128),
    hostId: idToken,
    incarnation: idToken,
    ownerPrincipalId: boundedString(1, 128),
    schemaVersion: safeInt(1, 10000),
    revocationCheckedAtMs: safeInt(1),
    lastCheckAtMs: safeInt(1),
    activeManifestDigest: digest,
    targetManifestDigest: nullable(digest),
    stagedManifestDigest: nullable(digest),
    activeTransitionId: nullable(idToken),
    currentStep: nullable(stepName),
    rolloutGeneration: safeInt(0),
  },
);
export type InstallationInventory = ReadShape<
  typeof INSTALLATION_INVENTORY_SHAPE
>;
