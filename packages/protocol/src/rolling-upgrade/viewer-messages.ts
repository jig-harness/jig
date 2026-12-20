// Scope: browser-safe, zero-Node-import wire shapes for read-only rolling
// upgrade status exposed identically in Fleet Health and the admin command.
// Contains no host-listener paths so browser bundle isolation stays intact.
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

export const ROLLOUT_STATUS_PATH = "/feed/rollout/status";

const digest = text(DIGEST_PATTERN);
const idToken = text(IDENTIFIER_PATTERN);

export const FAILED_PROBE_SUMMARY_SHAPE = closed({
  probeKind: oneOf([
    "read",
    "eligible-start",
    "handover",
    "canary",
    "capacity",
  ]),
  observedAtMs: safeInt(1),
  measuredDurationMs: safeInt(0),
  budgetMs: safeInt(0),
  bracketed: bool,
  reason: boundedString(1, 512),
});
export type FailedProbeSummary = ReadShape<typeof FAILED_PROBE_SUMMARY_SHAPE>;

export const ROLLOUT_APPROVAL_SUMMARY_SHAPE = closed(
  {
    status: oneOf([
      "none",
      "operator-approved",
      "preauthorized",
      "expired",
      "revoked",
    ]),
    preauthorized: bool,
  },
  {
    approvedBy: boundedString(1, 128),
    approvedAtMs: safeInt(1),
    expiresAtMs: safeInt(1),
    maxUnavailableHosts: safeInt(0, 10000),
    windowStartMs: safeInt(1),
    windowEndMs: safeInt(1),
    announcedPause: bool,
  },
);
export type RolloutApprovalSummary = ReadShape<
  typeof ROLLOUT_APPROVAL_SUMMARY_SHAPE
>;

export const REDACTED_INSTALLATION_STATUS_SHAPE = closed(
  {
    installationId: idToken,
    role: oneOf(["hub", "dispatcher", "integration", "front", "local-harness"]),
    platform: boundedString(1, 64),
    status: oneOf([
      "active",
      "draining",
      "unreachable",
      "fenced",
      "revoked",
      "absent-optional",
    ]),
    currentDigests: recordOf(
      /^[a-z][a-z0-9._:-]{0,63}$/,
      boundedString(1, 128),
      32,
    ),
    targetDigests: recordOf(
      /^[a-z][a-z0-9._:-]{0,63}$/,
      boundedString(1, 128),
      32,
    ),
    drainingJobs: safeInt(0, 10000),
    outstandingJobs: safeInt(0, 10000),
    revocationFresh: bool,
    packageSetStatus: oneOf([
      "current",
      "mixed-allowed",
      "mismatch",
      "revoked",
      "unknown",
    ]),
    safeNextAction: boundedString(1, 256),
  },
  {
    label: boundedString(1, 128),
    lastCheckAtMs: safeInt(1),
    lastContactAtMs: safeInt(1),
    updateAgeMs: safeInt(0),
    currentStep: nullable(boundedString(1, 64)),
    owner: boundedString(1, 128),
    stagedDigests: recordOf(
      /^[a-z][a-z0-9._:-]{0,63}$/,
      boundedString(1, 128),
      32,
    ),
    absentOptionalComponents: listOf(boundedString(1, 64), 0, 16),
  },
);
export type RedactedInstallationStatus = ReadShape<
  typeof REDACTED_INSTALLATION_STATUS_SHAPE
>;

export const REDACTED_ROLLOUT_STATUS_SHAPE = closed(
  {
    rolloutGeneration: safeInt(0),
    state: oneOf([
      "idle",
      "active",
      "paused",
      "halted",
      "outage-scheduled",
      "blocked",
    ]),
    approval: ROLLOUT_APPROVAL_SUMMARY_SHAPE,
    drainingJobs: safeInt(0, 100000),
    unavailableCapacity: safeInt(0, 100000),
    visibleInstallations: safeInt(0, 10000),
    upgradedInstallations: safeInt(0, 10000),
    safeNextAction: boundedString(1, 256),
    supportedViewerExchangeVersions: listOf(safeInt(1, 1000), 1, 16),
    withdrawnViewerExchangeVersions: listOf(safeInt(1, 1000), 0, 16),
    installations: listOf(REDACTED_INSTALLATION_STATUS_SHAPE, 0, 200),
  },
  {
    activeTransitionId: nullable(idToken),
    currentStep: nullable(boundedString(1, 64)),
    targetStep: nullable(boundedString(1, 64)),
    currentManifestDigest: digest,
    targetManifestDigest: nullable(digest),
    remainingOverlapMs: nullable(safeInt(0)),
    failedProbe: nullable(FAILED_PROBE_SUMMARY_SHAPE),
    owner: nullable(boundedString(1, 128)),
    pauseReason: nullable(boundedString(1, 512)),
  },
);
export type RedactedRolloutStatus = ReadShape<
  typeof REDACTED_ROLLOUT_STATUS_SHAPE
>;

export const ROLLOUT_STATUS_REQUEST_SHAPE = closed({
  kind: literal("rollout.status"),
  v: literal(1),
  id: idToken,
  payload: closed(
    {},
    {
      installationId: idToken,
    },
  ),
});
export type RolloutStatusRequest = ReadShape<
  typeof ROLLOUT_STATUS_REQUEST_SHAPE
>;

export const ROLLOUT_STATUS_REPLY_SHAPE = closed({
  kind: literal("rollout.status"),
  v: literal(1),
  id: idToken,
  replyTo: idToken,
  payload: closed({
    grantRevision: safeInt(1),
    grantExpiresAtMs: safeInt(1),
    scopeDigest: digest,
    serverTimeMs: safeInt(1),
    status: REDACTED_ROLLOUT_STATUS_SHAPE,
  }),
});
export type RolloutStatusReply = ReadShape<typeof ROLLOUT_STATUS_REPLY_SHAPE>;
