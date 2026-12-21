// Scope: what the signed files of a rolling upgrade hold: a release manifest, a
// transition between two releases, a revocation, and the statement that a list
// of revocations is complete (design/hub-rolling-upgrades.md).
import {
  bool,
  boundedString,
  closed,
  DIGEST_PATTERN,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  oneOf,
  type ReadShape,
  recordOf,
  safeInt,
  SIGNATURE_PATTERN,
  text,
  unionOf,
  VERSION_PATTERN,
} from "./shape.ts";

export const RELEASE_MANIFEST_SCHEMA = "jig-hub-release-manifest/v2";
export const TRANSITION_SCHEMA = "jig-release-transition/v1";
export const REVOCATION_SCHEMA = "jig-release-revocation/v1";
export const FRESHNESS_SCHEMA = "jig-revocation-freshness/v1";

/** Every package that a Hub and its hosts run. */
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

const digest = text(DIGEST_PATTERN);
const id = text(IDENTIFIER_PATTERN);
const platform = text(/^[a-z][a-z0-9-]{1,31}$/);
const stepName = text(/^[a-z][a-z0-9-]{0,63}$/);
const TOOL = /^[a-z][a-z0-9-]{0,31}$/;
const schemaVersion = safeInt(1, 10_000);
const exchangeVersions = listOf(safeInt(1, 1000), 1, 16);

const versionsByOperation = recordOf(
  /^[a-z][a-z0-9._-]{0,63}$/,
  safeInt(1, 1000),
  128,
);

const signed = {
  signature: closed({
    algorithm: literal("ed25519"),
    keyId: digest,
    value: text(SIGNATURE_PATTERN),
  }),
};

/** One package. It is the same files on every platform, so it has one digest. */
const COMPONENT = closed(
  { component: oneOf(COMPONENT_NAMES), version: text(VERSION_PATTERN), digest },
  { toolId: text(TOOL) },
);

const MANIFEST = closed({
  sequence: safeInt(1),
  manifestId: id,
  issuedAtMs: safeInt(1),
  schemaVersion,
  hostExchangeVersions: exchangeVersions,
  viewerExchangeVersions: exchangeVersions,
  platforms: listOf(platform, 1, 16),
  components: listOf(COMPONENT, 1, 64),
});
export type ReleaseManifest = ReadShape<typeof MANIFEST>;

export const SIGNED_MANIFEST = closed({
  schema: literal(RELEASE_MANIFEST_SCHEMA),
  manifest: MANIFEST,
  ...signed,
});
export type SignedReleaseManifest = ReadShape<typeof SIGNED_MANIFEST>;

/** The exact digest that was tested, or that the package was absent. */
const TESTED = unionOf(literal("absent-optional"), digest);
export type TestedDigest = ReadShape<typeof TESTED>;

const hostSet = {
  dispatcher: digest,
  harness: digest,
  plugin: TESTED,
  integration: TESTED,
};
const hostVariants = {
  /** The plugin of a tool, where it differs from `plugin`. */
  toolPlugins: recordOf(TOOL, TESTED, 16),
  /** What a host may lack here, because this very set was tested without it: the
   * poller runs on one host of a fleet, and the others have none. */
  testedWithout: listOf(oneOf(["integration", "plugin"]), 0, 2),
};

/** One row of the design's table: what ran together when it was tested. */
const STEP = closed(
  {
    step: stepName,
    hub: digest,
    front: TESTED,
    app: digest,
    ...hostSet,
    hostExchangeVersions: exchangeVersions,
    viewerExchangeVersions: exchangeVersions,
    schemaVersions: listOf(schemaVersion, 1, 16),
  },
  {
    ...hostVariants,
    /** Hosts of another set that were tested beside this one. */
    otherHosts: listOf(closed(hostSet, hostVariants), 0, 32),
  },
);
export type TransitionStep = ReadShape<typeof STEP>;

const EDGE = closed({
  fromStep: stepName,
  toStep: stepName,
  direction: oneOf(["forward", "reverse"]),
  requiresDrain: bool,
  requiresHubHandover: bool,
  /** The move itself was run, not only the steps on either side. */
  exercised: bool,
  /** The old and the new software each read what the other one wrote. */
  readableBothWays: bool,
});
export type TransitionEdge = ReadShape<typeof EDGE>;

const EVIDENCE = closed({
  stepsExercised: listOf(stepName, 1, 64),
  oldAndNewHostsTogether: bool,
  cachedAppsAgainstLaterSteps: bool,
  directClients: bool,
  toolsMovedSeparately: bool,
  operatorRace: bool,
  offlinePinChange: bool,
  harnessSwitchDuringAttempt: bool,
  substitutedBinaryRejected: bool,
  expiredSessionRejected: bool,
  reverseAgainstTargetState: bool,
  engines: listOf(oneOf(["sqlite", "postgres"]), 1, 4),
  platforms: listOf(platform, 1, 16),
  /** What stands in front of the Hub and is not part of the signed set. */
  externalDependencies: listOf(
    closed({ name: boundedString(1, 128), identityContractTested: bool }),
    0,
    16,
  ),
});
export type TransitionEvidence = ReadShape<typeof EVIDENCE>;

const TRANSITION = closed(
  {
    transitionId: id,
    sequence: safeInt(1),
    sourceManifestDigest: digest,
    targetManifestDigest: digest,
    steps: listOf(STEP, 2, 64),
    edges: listOf(EDGE, 1, 128),
    operations: versionsByOperation,
    platforms: listOf(platform, 1, 16),
    evidence: EVIDENCE,
    issuedAtMs: safeInt(1),
    expiresAtMs: safeInt(1),
    recoveryPaths: listOf(
      closed(
        {
          kind: oneOf(["reverse", "repair-forward", "verified-restore"]),
          description: boundedString(1, 256),
        },
        { fromStep: stepName, toStep: stepName },
      ),
      1,
      16,
    ),
  },
  { predecessorTransitionId: id },
);
export type Transition = ReadShape<typeof TRANSITION>;

export const SIGNED_TRANSITION = closed({
  schema: literal(TRANSITION_SCHEMA),
  transition: TRANSITION,
  ...signed,
});
export type SignedTransition = ReadShape<typeof SIGNED_TRANSITION>;

const REVOCATION = closed({
  revocationId: id,
  sequence: safeInt(1),
  manifestDigests: listOf(digest, 0, 128),
  componentDigests: listOf(digest, 0, 256),
  transitionIds: listOf(id, 0, 128),
  reason: boundedString(1, 512),
  issuedAtMs: safeInt(1),
});
export type Revocation = ReadShape<typeof REVOCATION>;

export const SIGNED_REVOCATION = closed({
  schema: literal(REVOCATION_SCHEMA),
  revocation: REVOCATION,
  ...signed,
});
export type SignedRevocation = ReadShape<typeof SIGNED_REVOCATION>;

const FRESHNESS = closed({
  checkedAtMs: safeInt(1),
  highestSequence: safeInt(0),
  /** Every revocation in force and the digest of its body, so that a list with
   * one missing, or with another body under a listed name, is refused. */
  revocations: listOf(closed({ revocationId: id, digest }), 0, 256),
});

export const SIGNED_FRESHNESS = closed({
  schema: literal(FRESHNESS_SCHEMA),
  freshness: FRESHNESS,
  ...signed,
});
export type SignedFreshness = ReadShape<typeof SIGNED_FRESHNESS>;
