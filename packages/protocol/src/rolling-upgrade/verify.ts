// Scope: cryptographic and semantic verification for rolling-upgrade manifests,
// signed transitions, emergency revocations, freshness bounds, explicit
// intermediate combinations (never inferring pairwise), and multi-release paths.
import {
  digestCanonical,
  type TrustedRoot,
  verifyArtifactSignature,
} from "./canonical.ts";
import {
  type ComponentName,
  type ReleaseManifestV2,
  RELEASE_MANIFEST_V2_SCHEMA,
  type RevocationBody,
  type RevocationFreshnessBody,
  REVOCATION_FRESHNESS_SCHEMA,
  SIGNED_RELEASE_MANIFEST_V2_SHAPE,
  SIGNED_REVOCATION_FRESHNESS_SHAPE,
  SIGNED_REVOCATION_SCHEMA,
  SIGNED_REVOCATION_SHAPE,
  SIGNED_TRANSITION_SCHEMA,
  SIGNED_TRANSITION_SHAPE,
  type StepComponentValue,
  type TransitionBody,
  type TransitionStepState,
} from "./schemas.ts";

export type VerifyFailureCode =
  | "invalid-artifact"
  | "untrusted-key"
  | "invalid-signature"
  | "expired-transition"
  | "revoked-artifact"
  | "revocation-stale"
  | "incomplete-evidence"
  | "unlisted-combination"
  | "sequence-replay"
  | "missing-predecessor"
  | "incompatible-change";

export type VerifyOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: VerifyFailureCode;
      readonly reason: string;
    };

const ok = <T>(value: T): VerifyOutcome<T> => ({ ok: true, value });
const fail = (
  code: VerifyFailureCode,
  reason: string,
): VerifyOutcome<never> => ({ ok: false, code, reason });

export interface VerifiedManifest {
  readonly manifest: ReleaseManifestV2;
  readonly manifestDigest: string;
  readonly keyId: string;
}

export interface VerifiedTransition {
  readonly transition: TransitionBody;
  readonly transitionDigest: string;
  readonly keyId: string;
}

export interface VerifiedRevocation {
  readonly revocation: RevocationBody;
  readonly revocationDigest: string;
  readonly keyId: string;
}

export interface VerifiedFreshness {
  readonly freshness: RevocationFreshnessBody;
  readonly keyId: string;
}

/** Verifies a signed release manifest v2 against pinned trust roots. */
export function verifyReleaseManifestV2(
  input: unknown,
  trustRoots: readonly TrustedRoot[],
): VerifyOutcome<VerifiedManifest> {
  const parsed = SIGNED_RELEASE_MANIFEST_V2_SHAPE(input, "manifest");
  if (!parsed.ok) {
    return fail(
      "invalid-artifact",
      `Release manifest failed schema validation at ${parsed.at}.`,
    );
  }
  const { manifest, signature } = parsed.value;
  const sig = verifyArtifactSignature(
    RELEASE_MANIFEST_V2_SCHEMA,
    manifest,
    signature,
    trustRoots,
  );
  if (!sig.ok) return fail(sig.code, sig.reason);
  const seen = new Set<string>();
  for (const entry of manifest.components) {
    const key = `${entry.component}:${entry.platform ?? "*"}:${entry.toolId ?? "*"}`;
    if (seen.has(key)) {
      return fail(
        "invalid-artifact",
        `Release manifest lists component ${key} more than once.`,
      );
    }
    seen.add(key);
  }
  return ok({
    manifest,
    manifestDigest: digestCanonical(manifest),
    keyId: sig.root.keyId,
  });
}

function edgeEvidenceProblem(
  transition: TransitionBody,
  stepNames: ReadonlySet<string>,
): string | undefined {
  for (const edge of transition.allowedSteps) {
    if (!stepNames.has(edge.fromStep) || !stepNames.has(edge.toStep)) {
      return `Transition edge ${edge.fromStep} -> ${edge.toStep} names an unknown step.`;
    }
    const missingReverseProof =
      edge.direction === "reverse" &&
      (!edge.testedAgainstTargetState ||
        !transition.testEvidence.reverseStepsTestedAgainstTargetState);
    if (missingReverseProof) {
      return `Reverse step ${edge.fromStep} -> ${edge.toStep} lacks proof against target-written state.`;
    }
    if (transition.kind === "rolling" && !edge.dualDirectionReadable) {
      return `Rolling step ${edge.fromStep} -> ${edge.toStep} must prove dual-direction storage readability.`;
    }
  }
  return undefined;
}

function rollingCoverageProblem(
  transition: TransitionBody,
): string | undefined {
  if (transition.kind !== "rolling") return undefined;
  const ev = transition.testEvidence;
  const complete =
    ev.simultaneousOldNewHosts &&
    ev.cachedAppsAgainstLaterRows &&
    ev.operatorRaceTested &&
    ev.offlinePinChangeTested &&
    ev.sharedHarnessMidAttemptTested &&
    ev.binarySubstitutionRejected &&
    ev.expiredSessionReplayRejected;
  return complete
    ? undefined
    : "Rolling transition evidence must cover mixed hosts, cached apps, operator races, offline pin loss, mid-attempt harness switch, binary substitution, and expired-session replay.";
}

function transitionEvidenceProblem(
  transition: TransitionBody,
): string | undefined {
  const stepNames = new Set<string>();
  const exercised = new Set(transition.testEvidence.matrixRowsExercised);
  for (const step of transition.steps) {
    if (stepNames.has(step.step)) {
      return `Transition lists step ${step.step} more than once.`;
    }
    if (!exercised.has(step.step)) {
      return `Transition step ${step.step} lacks signed matrix test evidence.`;
    }
    stepNames.add(step.step);
  }
  return (
    edgeEvidenceProblem(transition, stepNames) ??
    rollingCoverageProblem(transition)
  );
}

export interface VerifyTransitionOptions {
  /** Allow verifying historical expired transitions when checking enrollment lineage. */
  readonly allowExpired?: boolean;
  /** Minimum strictly monotonic sequence already accepted (reject replays). */
  readonly minimumSequence?: number;
}

/** Verifies a signed transition against pinned trust roots, expiry, and evidence completeness. */
export function verifySignedTransition(
  input: unknown,
  trustRoots: readonly TrustedRoot[],
  nowMs: number,
  options: VerifyTransitionOptions = {},
): VerifyOutcome<VerifiedTransition> {
  const parsed = SIGNED_TRANSITION_SHAPE(input, "transition");
  if (!parsed.ok) {
    return fail(
      "invalid-artifact",
      `Signed transition failed schema validation at ${parsed.at}.`,
    );
  }
  const { transition, signature } = parsed.value;
  const sig = verifyArtifactSignature(
    SIGNED_TRANSITION_SCHEMA,
    transition,
    signature,
    trustRoots,
  );
  if (!sig.ok) return fail(sig.code, sig.reason);
  if (transition.expiresAtMs <= transition.issuedAtMs) {
    return fail(
      "invalid-artifact",
      "Signed transition expiresAtMs must be after issuedAtMs.",
    );
  }
  if (!options.allowExpired && nowMs >= transition.expiresAtMs) {
    return fail(
      "expired-transition",
      `Transition ${transition.transitionId} expired at ${transition.expiresAtMs}.`,
    );
  }
  if (
    options.minimumSequence !== undefined &&
    transition.sequence <= options.minimumSequence
  ) {
    return fail(
      "sequence-replay",
      `Transition sequence ${transition.sequence} does not advance past ${options.minimumSequence}.`,
    );
  }
  const evidenceProblem = transitionEvidenceProblem(transition);
  if (evidenceProblem !== undefined) {
    return fail("incomplete-evidence", evidenceProblem);
  }
  return ok({
    transition,
    transitionDigest: digestCanonical(transition),
    keyId: sig.root.keyId,
  });
}

/** Verifies a signed emergency revocation against pinned trust roots. */
export function verifySignedRevocation(
  input: unknown,
  trustRoots: readonly TrustedRoot[],
): VerifyOutcome<VerifiedRevocation> {
  const parsed = SIGNED_REVOCATION_SHAPE(input, "revocation");
  if (!parsed.ok) {
    return fail(
      "invalid-artifact",
      `Signed revocation failed schema validation at ${parsed.at}.`,
    );
  }
  const { revocation, signature } = parsed.value;
  const sig = verifyArtifactSignature(
    SIGNED_REVOCATION_SCHEMA,
    revocation,
    signature,
    trustRoots,
  );
  if (!sig.ok) return fail(sig.code, sig.reason);
  return ok({
    revocation,
    revocationDigest: digestCanonical(revocation),
    keyId: sig.root.keyId,
  });
}

/** Verifies a signed revocation freshness assertion against pinned trust roots and operator freshness bound. */
export function verifyRevocationFreshness(
  input: unknown,
  trustRoots: readonly TrustedRoot[],
  nowMs: number,
  maxAgeMs: number,
): VerifyOutcome<VerifiedFreshness> {
  const parsed = SIGNED_REVOCATION_FRESHNESS_SHAPE(input, "freshness");
  if (!parsed.ok) {
    return fail(
      "invalid-artifact",
      `Revocation freshness assertion failed schema validation at ${parsed.at}.`,
    );
  }
  const { freshness, signature } = parsed.value;
  const sig = verifyArtifactSignature(
    REVOCATION_FRESHNESS_SCHEMA,
    freshness,
    signature,
    trustRoots,
  );
  if (!sig.ok) return fail(sig.code, sig.reason);
  if (
    nowMs >= freshness.expiresAtMs ||
    nowMs - freshness.checkedAtMs > maxAgeMs ||
    freshness.checkedAtMs > nowMs + 60_000
  ) {
    return fail(
      "revocation-stale",
      "Managed authorization expired because revocation freshness is stale.",
    );
  }
  return ok({ freshness, keyId: sig.root.keyId });
}

export function isRevokedAt(
  revocation: RevocationBody,
  nowMs: number,
): boolean {
  return nowMs >= revocation.effectiveAtMs;
}

export function isManifestRevoked(
  manifestDigest: string,
  revocations: readonly RevocationBody[],
  nowMs: number,
): RevocationBody | undefined {
  return revocations.find(
    (rev) =>
      isRevokedAt(rev, nowMs) &&
      rev.revokedManifestDigests.includes(manifestDigest),
  );
}

export function isComponentDigestRevoked(
  componentDigest: string,
  revocations: readonly RevocationBody[],
  nowMs: number,
): RevocationBody | undefined {
  return revocations.find(
    (rev) =>
      isRevokedAt(rev, nowMs) &&
      rev.revokedComponentDigests.includes(componentDigest),
  );
}

export function isTransitionRevoked(
  transitionId: string,
  revocations: readonly RevocationBody[],
  nowMs: number,
): RevocationBody | undefined {
  return revocations.find(
    (rev) =>
      isRevokedAt(rev, nowMs) &&
      rev.revokedTransitionIds.includes(transitionId),
  );
}

export function isRecoveryTargetRevoked(
  targetManifestDigest: string,
  revocations: readonly RevocationBody[],
  nowMs: number,
): RevocationBody | undefined {
  return revocations.find(
    (rev) =>
      isRevokedAt(rev, nowMs) &&
      (rev.revokedRecoveryTargets.includes(targetManifestDigest) ||
        rev.revokedManifestDigests.includes(targetManifestDigest)),
  );
}

export interface HostComponentTuple {
  readonly hubDigest: string;
  readonly frontDigest?: StepComponentValue;
  readonly integrationDigest?: StepComponentValue;
  readonly dispatcherDigest?: string;
  readonly harnessDigest?: string;
  readonly pluginDigest?: StepComponentValue;
  readonly toolPlugins?: Readonly<Record<string, StepComponentValue>>;
  readonly hostExchangeVersion: number;
  readonly schemaVersion: number;
}

function matchesToolPlugins(
  stepPlugins: Readonly<Record<string, StepComponentValue>> | undefined,
  candidatePlugins: Readonly<Record<string, StepComponentValue>> | undefined,
): boolean {
  if (!candidatePlugins || !stepPlugins) return true;
  return Object.entries(candidatePlugins).every(
    ([tool, digest]) => stepPlugins[tool] === digest,
  );
}

function matchesHostGroup(
  group: {
    readonly dispatcher: string;
    readonly harness: string;
    readonly plugin: StepComponentValue;
    readonly integration: StepComponentValue;
  },
  candidate: HostComponentTuple,
): boolean {
  if (
    candidate.dispatcherDigest !== undefined &&
    group.dispatcher !== candidate.dispatcherDigest
  )
    return false;
  if (
    candidate.harnessDigest !== undefined &&
    group.harness !== candidate.harnessDigest
  )
    return false;
  if (
    candidate.pluginDigest !== undefined &&
    group.plugin !== candidate.pluginDigest
  )
    return false;
  if (
    candidate.integrationDigest !== undefined &&
    candidate.integrationDigest !== "absent-optional" &&
    group.integration !== candidate.integrationDigest
  )
    return false;
  return true;
}

function matchesHostStep(
  step: TransitionStepState,
  candidate: HostComponentTuple,
): boolean {
  if (step.hub !== candidate.hubDigest) return false;
  if (!step.allowedHostExchangeVersions.includes(candidate.hostExchangeVersion))
    return false;
  if (!step.allowedSchemaVersions.includes(candidate.schemaVersion))
    return false;
  if (
    candidate.frontDigest !== undefined &&
    candidate.frontDigest !== "absent-optional" &&
    step.front !== candidate.frontDigest
  ) {
    return false;
  }
  const groupMatches =
    matchesHostGroup(step, candidate) ||
    (step.allowedHostDigests ?? []).some((group) =>
      matchesHostGroup(group, candidate),
    );
  return (
    groupMatches && matchesToolPlugins(step.toolPlugins, candidate.toolPlugins)
  );
}

/** Checks a concrete component combination against explicit allowed transition steps
 * (never inferring compatibility pairwise) and active emergency revocations. */
export function evaluateHostCombination(
  transition: TransitionBody,
  candidate: HostComponentTuple,
  revocations: readonly RevocationBody[],
  nowMs: number,
  requiredStep?: string,
): VerifyOutcome<TransitionStepState> {
  if (nowMs >= transition.expiresAtMs) {
    return fail(
      "expired-transition",
      `Transition ${transition.transitionId} overlap expired at ${transition.expiresAtMs}.`,
    );
  }
  const revTransition = isTransitionRevoked(
    transition.transitionId,
    revocations,
    nowMs,
  );
  if (revTransition) {
    return fail(
      "revoked-artifact",
      `Transition ${transition.transitionId} was revoked by ${revTransition.revocationId}.`,
    );
  }
  const digestsToCheck = [
    candidate.hubDigest,
    candidate.frontDigest,
    candidate.integrationDigest,
    candidate.dispatcherDigest,
    candidate.harnessDigest,
    candidate.pluginDigest,
    ...Object.values(candidate.toolPlugins ?? {}),
  ].filter(
    (entry): entry is string =>
      entry !== undefined && entry !== "absent-optional",
  );
  for (const digest of digestsToCheck) {
    const revoked = isComponentDigestRevoked(digest, revocations, nowMs);
    if (revoked) {
      return fail(
        "revoked-artifact",
        `Component digest ${digest} was revoked by ${revoked.revocationId}.`,
      );
    }
  }
  const steps = requiredStep
    ? transition.steps.filter((step) => step.step === requiredStep)
    : transition.steps;
  const matched = steps.find((step) => matchesHostStep(step, candidate));
  if (!matched) {
    return fail(
      "unlisted-combination",
      requiredStep
        ? `Active component digests do not match reserved step ${requiredStep} of ${transition.transitionId}.`
        : `Active component digests are not an explicitly tested combination in ${transition.transitionId}.`,
    );
  }
  return ok(matched);
}

function isTransitionUsableForEnrollment(
  candidate: TransitionBody,
  revocations: readonly RevocationBody[],
  nowMs: number,
): boolean {
  return (
    nowMs < candidate.expiresAtMs &&
    !isTransitionRevoked(candidate.transitionId, revocations, nowMs) &&
    !isManifestRevoked(candidate.targetManifestDigest, revocations, nowMs)
  );
}

function validOutboundTransitions(
  sourceDigest: string,
  transitions: readonly TransitionBody[],
  revocations: readonly RevocationBody[],
  nowMs: number,
): {
  readonly usable: readonly TransitionBody[];
  readonly hadInvalid: boolean;
} {
  const outgoing = transitions
    .filter((t) => t.sourceManifestDigest === sourceDigest)
    .sort((a, b) => b.sequence - a.sequence);
  const usable: TransitionBody[] = [];
  let hadInvalid = false;
  for (const candidate of outgoing) {
    if (isTransitionUsableForEnrollment(candidate, revocations, nowMs)) {
      usable.push(candidate);
    } else {
      hadInvalid = true;
    }
  }
  return { usable, hadInvalid };
}

/** Finds a valid signed enrollment sequence path from `recordedManifestDigest` to
 * `targetManifestDigest`, refusing expired or revoked required steps and never
 * activating an invalid intermediate artifact. */
export function findSignedEnrollmentPath(
  recordedManifestDigest: string,
  targetManifestDigest: string,
  transitions: readonly TransitionBody[],
  revocations: readonly RevocationBody[],
  nowMs: number,
): VerifyOutcome<readonly TransitionBody[]> {
  if (isManifestRevoked(targetManifestDigest, revocations, nowMs)) {
    return fail(
      "revoked-artifact",
      `Target manifest ${targetManifestDigest} is revoked.`,
    );
  }
  if (recordedManifestDigest === targetManifestDigest) return ok([]);

  const queue: Array<{
    readonly current: string;
    readonly path: readonly TransitionBody[];
  }> = [{ current: recordedManifestDigest, path: [] }];
  const visited = new Set<string>([recordedManifestDigest]);
  let sawExpiredOrRevokedStep = false;

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    const { usable, hadInvalid } = validOutboundTransitions(
      item.current,
      transitions,
      revocations,
      nowMs,
    );
    sawExpiredOrRevokedStep ||= hadInvalid;
    for (const candidate of usable) {
      const nextPath = [...item.path, candidate];
      if (candidate.targetManifestDigest === targetManifestDigest) {
        return ok(nextPath);
      }
      if (!visited.has(candidate.targetManifestDigest)) {
        visited.add(candidate.targetManifestDigest);
        queue.push({ current: candidate.targetManifestDigest, path: nextPath });
      }
    }
  }
  return fail(
    sawExpiredOrRevokedStep ? "expired-transition" : "missing-predecessor",
    sawExpiredOrRevokedStep
      ? "A required signed enrollment step has expired or been revoked; require a direct signed transition or explicit enrollment repair."
      : `No signed transition sequence connects ${recordedManifestDigest} to ${targetManifestDigest}; require a direct signed transition or explicit enrollment repair.`,
  );
}

/** Verifies whether `step` explicitly admits a shared harness serving every enrolled tool. */
export function sharedHarnessCompatibilityProblem(
  step: TransitionStepState,
  harnessDigest: string,
  enrolledTools: Readonly<Record<string, string>>,
): string | undefined {
  if (step.harness !== harnessDigest) {
    const variant = (step.allowedHostDigests ?? []).find(
      (v) => v.harness === harnessDigest,
    );
    if (!variant) {
      return `Harness ${harnessDigest} is not admitted in step ${step.step}.`;
    }
  }
  const toolIds = Object.keys(enrolledTools);
  if (toolIds.length === 0) return undefined;
  for (const [toolId, pluginDigest] of Object.entries(enrolledTools)) {
    const allowedByTool = step.toolPlugins?.[toolId];
    if (allowedByTool !== undefined) {
      if (allowedByTool !== pluginDigest) {
        return `Shared harness ${harnessDigest} cannot switch while enrolled tool ${toolId} (${pluginDigest}) is untested in step ${step.step}.`;
      }
    } else if (step.plugin !== pluginDigest) {
      return `Shared harness ${harnessDigest} cannot switch while enrolled tool ${toolId} (${pluginDigest}) is untested in step ${step.step}.`;
    }
  }
  return undefined;
}

export function componentDigestOf(
  manifest: ReleaseManifestV2,
  component: ComponentName,
  platform?: string,
  toolId?: string,
): string | undefined {
  return manifest.components.find(
    (entry) =>
      entry.component === component &&
      (platform === undefined ||
        entry.platform === undefined ||
        entry.platform === platform) &&
      (toolId === undefined || entry.toolId === toolId),
  )?.digest;
}
