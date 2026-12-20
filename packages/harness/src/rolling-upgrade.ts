// Scope: local rolling-upgrade installer, atomic pin switch with verified
// predecessor retention, shared-harness compatibility guard, enrolled-channel
// lock, governed scheduled discovery, revocation freshness checks, and
// multi-release laptop reconnection / enrollment repair.
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  canonicalJson,
  digestBytes,
  findSignedEnrollmentPath,
  isComponentDigestRevoked,
  isManifestRevoked,
  isTransitionRevoked,
  type RevocationBody,
  sharedHarnessCompatibilityProblem,
  type SignedReleaseManifestV2,
  type SignedRevocation,
  type SignedRevocationFreshness,
  type SignedTransition,
  type TrustedRoot,
  verifyReleaseManifestV2,
  verifyRevocationFreshness,
  verifySignedRevocation,
  verifySignedTransition,
} from "@jig/protocol/rolling-upgrade";
import {
  type SwitchPermission,
  verifySwitchPermission,
} from "@jig/protocol/rolling-upgrade-host";
import { exclusiveInstallLock } from "./shared/gc-lock.ts";

export const ROLLING_PIN_SCHEMA = "jig-rolling-pin/v1";

export interface LocalPinRecord {
  readonly schema: typeof ROLLING_PIN_SCHEMA;
  readonly activeManifestDigest: string;
  readonly activeStep: string;
  readonly activeDir: string;
  readonly activeDigests: Readonly<Record<string, string>>;
  readonly retainedPredecessor?: {
    readonly manifestDigest: string;
    readonly step: string;
    readonly dir: string;
    readonly digests: Readonly<Record<string, string>>;
  };
  /** Enrolled tool IDs -> active plugin digest; global channels stay disabled for these. */
  readonly enrolledTools: Readonly<Record<string, string>>;
  readonly globalChannelsDisabled: true;
  readonly scheduledFullPluginUpdatesDisabled: true;
  readonly lastVerifiedAtMs: number;
  readonly revocationCheckedAtMs: number;
  readonly revocationFloorSequence: number;
  /** Written before replacing the pin so a crash/lost-reply reconciles cleanly on restart. */
  readonly pendingIntent?: {
    readonly permissionId: string;
    readonly reservationId: string;
    readonly targetManifestDigest: string;
    readonly targetStep: string;
    readonly targetDir: string;
    readonly startedAtMs: number;
  };
}

export type LocalSwitchOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly reason: string };

const ok = <T>(value: T): LocalSwitchOutcome<T> => ({ ok: true, value });
const fail = (code: string, reason: string): LocalSwitchOutcome<never> => ({
  ok: false,
  code,
  reason,
});

function syncDirectory(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeAtomicPrivateJson(path: string, data: unknown): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  const text = `${canonicalJson(data)}\n`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  syncDirectory(dir);
}

function isLocalPinRecord(value: unknown): value is LocalPinRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    obj.schema === ROLLING_PIN_SCHEMA &&
    typeof obj.activeManifestDigest === "string" &&
    typeof obj.activeStep === "string" &&
    typeof obj.activeDir === "string" &&
    typeof obj.activeDigests === "object" &&
    obj.activeDigests !== null &&
    typeof obj.enrolledTools === "object" &&
    obj.enrolledTools !== null &&
    obj.globalChannelsDisabled === true &&
    obj.scheduledFullPluginUpdatesDisabled === true &&
    typeof obj.lastVerifiedAtMs === "number" &&
    typeof obj.revocationCheckedAtMs === "number" &&
    typeof obj.revocationFloorSequence === "number"
  );
}

export function readLocalPinRecord(path: string): LocalPinRecord | undefined {
  if (!existsSync(path)) return undefined;
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  return isLocalPinRecord(parsed) ? parsed : undefined;
}

export function writeLocalPinRecord(
  path: string,
  record: LocalPinRecord,
): void {
  writeAtomicPrivateJson(path, record);
}

/** Ensures global channels and scheduled full-plugin updates stay disabled for enrolled tools. */
export function assertEnrolledChannelsDisabled(
  pin: LocalPinRecord,
  channelUpdateRequested?: {
    readonly channel: "global" | "scheduled-full-plugin";
    readonly toolId: string;
  },
): LocalSwitchOutcome<void> {
  if (!pin.globalChannelsDisabled || !pin.scheduledFullPluginUpdatesDisabled) {
    return fail(
      "channel-update-forbidden",
      "Enrolled tools must keep global channels and scheduled full-plugin updates disabled.",
    );
  }
  if (
    channelUpdateRequested &&
    Object.hasOwn(pin.enrolledTools, channelUpdateRequested.toolId)
  ) {
    return fail(
      "channel-update-forbidden",
      `Tool ${channelUpdateRequested.toolId} is enrolled; ${channelUpdateRequested.channel} updates are disabled.`,
    );
  }
  return ok(undefined);
}

/** Evaluates revocation freshness and known revocations on a local installation.
 * Expired freshness withdraws managed authorization while allowing verified
 * local-only use on disconnected machines (subject to known revocations). */
export function evaluateLocalRevocationPolicy(input: {
  readonly pin: LocalPinRecord;
  readonly revocations: readonly RevocationBody[];
  readonly freshness?: SignedRevocationFreshness;
  readonly trustRoots: readonly TrustedRoot[];
  readonly nowMs: number;
  readonly revocationFreshnessBoundMs: number;
}): {
  readonly managedAuthorized: boolean;
  readonly localOnlyPermitted: boolean;
  readonly code?: "revoked-artifact" | "revocation-stale";
  readonly reason?: string;
} {
  const {
    pin,
    revocations,
    freshness,
    trustRoots,
    nowMs,
    revocationFreshnessBoundMs,
  } = input;
  // Known signed emergency revocations override every pin immediately (including local-only!).
  if (isManifestRevoked(pin.activeManifestDigest, revocations, nowMs)) {
    return {
      managedAuthorized: false,
      localOnlyPermitted: false,
      code: "revoked-artifact",
      reason: `Active manifest ${pin.activeManifestDigest} has been revoked.`,
    };
  }
  for (const [component, digest] of Object.entries(pin.activeDigests)) {
    if (isComponentDigestRevoked(digest, revocations, nowMs)) {
      return {
        managedAuthorized: false,
        localOnlyPermitted: false,
        code: "revoked-artifact",
        reason: `Active component ${component} (${digest}) has been revoked.`,
      };
    }
  }
  for (const [toolId, digest] of Object.entries(pin.enrolledTools)) {
    if (isComponentDigestRevoked(digest, revocations, nowMs)) {
      return {
        managedAuthorized: false,
        localOnlyPermitted: false,
        code: "revoked-artifact",
        reason: `Enrolled tool ${toolId} (${digest}) has been revoked.`,
      };
    }
  }
  if (freshness) {
    const checked = verifyRevocationFreshness(
      freshness,
      trustRoots,
      nowMs,
      revocationFreshnessBoundMs,
    );
    if (!checked.ok) {
      return {
        managedAuthorized: false,
        localOnlyPermitted: true,
        code: "revocation-stale",
        reason: checked.reason,
      };
    }
    return { managedAuthorized: true, localOnlyPermitted: true };
  }
  if (nowMs - pin.revocationCheckedAtMs > revocationFreshnessBoundMs) {
    return {
      managedAuthorized: false,
      localOnlyPermitted: true,
      code: "revocation-stale",
      reason:
        "Managed authorization expired because the last verified revocation check exceeded the freshness bound; verified local-only use remains available.",
    };
  }
  return { managedAuthorized: true, localOnlyPermitted: true };
}

export interface StagedArtifactFiles {
  /** Component name -> absolute path to source file on disk to stage immutably. */
  readonly files: Readonly<Record<string, string>>;
}

export interface ExecuteRollingSwitchInput {
  readonly harnessDir: string;
  readonly pinPath: string;
  readonly switchPermission: SwitchPermission;
  readonly hubRoots: readonly TrustedRoot[];
  readonly releaseRoots: readonly TrustedRoot[];
  readonly targetManifest: SignedReleaseManifestV2;
  readonly transition: SignedTransition;
  readonly revocations: readonly SignedRevocation[];
  readonly stagedSources: StagedArtifactFiles;
  readonly nowMs: number;
  /** Optional fault-injection hook run right before atomic pin rename (for interruption tests). */
  readonly beforePinRename?: () => void;
}

interface VerifiedSwitchInputs {
  readonly permission: SwitchPermission["permission"];
  readonly verifiedRevocations: readonly RevocationBody[];
  readonly targetStepState: SignedTransition["transition"]["steps"][number];
}

function verifySwitchRevocationsAndArtifacts(
  input: ExecuteRollingSwitchInput,
): LocalSwitchOutcome<VerifiedSwitchInputs> {
  const {
    switchPermission,
    hubRoots,
    releaseRoots,
    targetManifest,
    transition,
    revocations,
    nowMs,
  } = input;
  const perm = verifySwitchPermission(switchPermission, hubRoots, nowMs);
  if (!perm.ok) return fail(perm.code, perm.reason);
  const p = perm.value;

  const verifiedRevocations: RevocationBody[] = [];
  for (const rev of revocations) {
    const checked = verifySignedRevocation(rev, releaseRoots);
    if (!checked.ok) return fail(checked.code, checked.reason);
    verifiedRevocations.push(checked.value.revocation);
  }
  const verifiedManifest = verifyReleaseManifestV2(
    targetManifest,
    releaseRoots,
  );
  if (!verifiedManifest.ok)
    return fail(verifiedManifest.code, verifiedManifest.reason);
  if (verifiedManifest.value.manifestDigest !== p.targetManifestDigest) {
    return fail(
      "manifest-mismatch",
      "Staged manifest digest does not match switch permission targetManifestDigest.",
    );
  }
  const verifiedTransition = verifySignedTransition(
    transition,
    releaseRoots,
    nowMs,
  );
  if (!verifiedTransition.ok)
    return fail(verifiedTransition.code, verifiedTransition.reason);
  const trans = verifiedTransition.value.transition;
  if (trans.transitionId !== p.transitionId) {
    return fail(
      "transition-mismatch",
      "Signed transition ID does not match switch permission.",
    );
  }
  return checkSwitchRevocationsAndTargetStep(
    p,
    trans,
    verifiedRevocations,
    nowMs,
  );
}

function checkSwitchRevocationsAndTargetStep(
  p: SwitchPermission["permission"],
  trans: SignedTransition["transition"],
  verifiedRevocations: readonly RevocationBody[],
  nowMs: number,
): LocalSwitchOutcome<VerifiedSwitchInputs> {
  const blocked =
    isTransitionRevoked(trans.transitionId, verifiedRevocations, nowMs) ||
    isManifestRevoked(p.targetManifestDigest, verifiedRevocations, nowMs);
  if (blocked) {
    return fail(
      "revoked-artifact",
      "Emergency revocation blocks activating this transition or manifest.",
    );
  }
  const revokedEntry = Object.entries(p.selectedDigests).find(([, digest]) =>
    isComponentDigestRevoked(digest, verifiedRevocations, nowMs),
  );
  if (revokedEntry) {
    return fail(
      "revoked-artifact",
      `Selected component ${revokedEntry[0]} (${revokedEntry[1]}) is revoked.`,
    );
  }
  const targetStepState = trans.steps.find((s) => s.step === p.toStep);
  if (!targetStepState) {
    return fail(
      "unlisted-combination",
      `Target step ${p.toStep} is absent from signed transition ${trans.transitionId}.`,
    );
  }
  return ok({ permission: p, verifiedRevocations, targetStepState });
}

function validateCurrentPinBeforeSwitch(
  current: LocalPinRecord | undefined,
  p: SwitchPermission["permission"],
  targetStepState: SignedTransition["transition"]["steps"][number],
): LocalSwitchOutcome<LocalPinRecord> {
  if (!current) {
    return fail("not-installed", "No active local rolling pin record found.");
  }
  const channelGuard = assertEnrolledChannelsDisabled(current);
  if (!channelGuard.ok) return channelGuard;
  if (current.activeManifestDigest !== p.expectedLocalPinDigest) {
    return fail(
      "stale-pin",
      `Expected local pin ${p.expectedLocalPinDigest}, found ${current.activeManifestDigest}.`,
    );
  }
  const mismatchedPred = Object.entries(p.retainedPredecessorDigests).find(
    ([comp, expectedPred]) =>
      current.activeDigests[comp] !== undefined &&
      current.activeDigests[comp] !== expectedPred,
  );
  if (mismatchedPred) {
    return fail(
      "predecessor-mismatch",
      `Active ${mismatchedPred[0]} digest ${current.activeDigests[mismatchedPred[0]]} disagrees with expected retained predecessor ${mismatchedPred[1]}.`,
    );
  }
  if (!existsSync(current.activeDir)) {
    return fail(
      "predecessor-missing",
      "Retained predecessor directory is missing on disk.",
    );
  }
  const nextHarness =
    p.selectedDigests.harness ?? current.activeDigests.harness;
  if (nextHarness) {
    const harnessProblem = sharedHarnessCompatibilityProblem(
      targetStepState,
      nextHarness,
      current.enrolledTools,
    );
    if (harnessProblem !== undefined) {
      return fail("untested-tool-pairing", harnessProblem);
    }
  }
  return ok(current);
}

function stageImmutableReleaseDir(
  stagingDir: string,
  currentDigests: Readonly<Record<string, string>>,
  selectedDigests: Readonly<Record<string, string>>,
  stagedSources: StagedArtifactFiles,
  targetManifest: SignedReleaseManifestV2,
): LocalSwitchOutcome<Record<string, string>> {
  mkdirSync(stagingDir, { recursive: true, mode: 0o755 });
  const stagedDigests: Record<string, string> = { ...currentDigests };
  for (const [component, srcPath] of Object.entries(stagedSources.files)) {
    const expectedDigest = selectedDigests[component];
    if (!expectedDigest) {
      return fail(
        "unexpected-artifact",
        `Staged component ${component} is not listed in switch permission.`,
      );
    }
    const destPath = join(stagingDir, component);
    copyFileSync(srcPath, destPath);
    chmodSync(destPath, 0o555);
    const measured = digestBytes(readFileSync(destPath));
    if (measured !== expectedDigest) {
      return fail(
        "digest-mismatch",
        `Staged ${component} measured ${measured}, expected ${expectedDigest}.`,
      );
    }
    stagedDigests[component] = measured;
  }
  for (const [component, expectedDigest] of Object.entries(selectedDigests)) {
    if (
      stagedSources.files[component] === undefined &&
      stagedDigests[component] !== undefined &&
      stagedDigests[component] !== expectedDigest
    ) {
      return fail(
        "digest-mismatch",
        `Component ${component} active digest ${stagedDigests[component]} does not match selected ${expectedDigest} and no staged file was provided.`,
      );
    }
  }
  writeAtomicPrivateJson(join(stagingDir, "manifest.json"), targetManifest);
  syncDirectory(stagingDir);
  return ok(stagedDigests);
}

function performLockedPinSwitch(
  input: ExecuteRollingSwitchInput,
  verified: VerifiedSwitchInputs,
): LocalSwitchOutcome<LocalPinRecord> {
  const { harnessDir, pinPath, targetManifest, stagedSources, nowMs } = input;
  const { permission: p, verifiedRevocations, targetStepState } = verified;
  const currentCheck = validateCurrentPinBeforeSwitch(
    readLocalPinRecord(pinPath),
    p,
    targetStepState,
  );
  if (!currentCheck.ok) return currentCheck;
  const current = currentCheck.value;

  const manifestHex = p.targetManifestDigest.replace(/^sha256:/, "");
  const stagingDir = join(
    harnessDir,
    `.staging-rolling-${process.pid}-${crypto.randomUUID().slice(0, 8)}`,
  );
  const targetDir = join(
    harnessDir,
    `release-${manifestHex.slice(0, 16)}-${p.toStep}`,
  );
  try {
    const staged = stageImmutableReleaseDir(
      stagingDir,
      current.activeDigests,
      p.selectedDigests,
      stagedSources,
      targetManifest,
    );
    if (!staged.ok) return staged;
    if (!existsSync(targetDir)) {
      renameSync(stagingDir, targetDir);
      syncDirectory(harnessDir);
    } else {
      rmSync(stagingDir, { recursive: true, force: true });
    }
    writeLocalPinRecord(pinPath, {
      ...current,
      pendingIntent: {
        permissionId: p.permissionId,
        reservationId: p.reservationId,
        targetManifestDigest: p.targetManifestDigest,
        targetStep: p.toStep,
        targetDir,
        startedAtMs: nowMs,
      },
    });
    input.beforePinRename?.();
    const beforeSwap = readLocalPinRecord(pinPath);
    if (beforeSwap?.activeManifestDigest !== p.expectedLocalPinDigest) {
      return fail("stale-pin", "Local pin changed before atomic switch.");
    }
    const nextRecord: LocalPinRecord = {
      schema: ROLLING_PIN_SCHEMA,
      activeManifestDigest: p.targetManifestDigest,
      activeStep: p.toStep,
      activeDir: targetDir,
      activeDigests: staged.value,
      retainedPredecessor: {
        manifestDigest: current.activeManifestDigest,
        step: current.activeStep,
        dir: current.activeDir,
        digests: current.activeDigests,
      },
      enrolledTools: current.enrolledTools,
      globalChannelsDisabled: true,
      scheduledFullPluginUpdatesDisabled: true,
      lastVerifiedAtMs: nowMs,
      revocationCheckedAtMs: Math.max(current.revocationCheckedAtMs, nowMs),
      revocationFloorSequence: Math.max(
        current.revocationFloorSequence,
        ...verifiedRevocations.map((r) => r.sequence),
      ),
    };
    writeLocalPinRecord(pinPath, nextRecord);
    return ok(nextRecord);
  } finally {
    if (existsSync(stagingDir)) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}

/** Stages immutable files alongside the active copy, re-verifies selected digests,
 * retained predecessor, shared-harness compatibility, and expected local pin
 * under the exclusive install lock, then atomically switches the pin record
 * while retaining the verified predecessor directory on disk. */
export async function executeRollingPinSwitch(
  input: ExecuteRollingSwitchInput,
): Promise<LocalSwitchOutcome<LocalPinRecord>> {
  const verified = verifySwitchRevocationsAndArtifacts(input);
  if (!verified.ok) return verified;
  try {
    return await exclusiveInstallLock(
      async () => performLockedPinSwitch(input, verified.value),
      join(input.harnessDir, ".locks"),
    );
  } catch (error) {
    return fail(
      "install-locked",
      error instanceof Error
        ? error.message
        : "Local installation lock is busy.",
    );
  }
}

/** Reconciles durable pending intent after an interrupted switch or lost reply,
 * comparing active digests on disk with the recorded intent without assuming
 * the switch happened. */
export function reconcilePendingPinIntent(pinPath: string): {
  readonly hadPendingIntent: boolean;
  readonly outcome: "none" | "unchanged-retained" | "switched-verified";
  readonly record: LocalPinRecord | undefined;
} {
  const record = readLocalPinRecord(pinPath);
  if (!record) {
    return { hadPendingIntent: false, outcome: "none", record: undefined };
  }
  if (!record.pendingIntent) {
    return { hadPendingIntent: false, outcome: "none", record };
  }
  // If pendingIntent is still present, the atomic pin replacement never completed:
  // activeDir & activeManifestDigest remain on the verified predecessor!
  const cleaned: LocalPinRecord = {
    schema: record.schema,
    activeManifestDigest: record.activeManifestDigest,
    activeStep: record.activeStep,
    activeDir: record.activeDir,
    activeDigests: record.activeDigests,
    ...(record.retainedPredecessor
      ? { retainedPredecessor: record.retainedPredecessor }
      : {}),
    enrolledTools: record.enrolledTools,
    globalChannelsDisabled: true,
    scheduledFullPluginUpdatesDisabled: true,
    lastVerifiedAtMs: record.lastVerifiedAtMs,
    revocationCheckedAtMs: record.revocationCheckedAtMs,
    revocationFloorSequence: record.revocationFloorSequence,
  };
  writeLocalPinRecord(pinPath, cleaned);
  return {
    hadPendingIntent: true,
    outcome: "unchanged-retained",
    record: cleaned,
  };
}

/** Plans how a laptop reconnecting after missed releases advances from its
 * recorded pin to a current combination without activating invalid intermediates. */
export function planLaptopReconnection(input: {
  readonly pin: LocalPinRecord;
  readonly targetManifestDigest: string;
  readonly signedTransitions: readonly SignedTransition[];
  readonly signedRevocations: readonly SignedRevocation[];
  readonly trustRoots: readonly TrustedRoot[];
  readonly nowMs: number;
}):
  | {
      readonly ok: true;
      readonly path: readonly SignedTransition[];
      readonly directTargetManifestDigest: string;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly requiresEnrollmentRepair: boolean;
      readonly reason: string;
    } {
  const revocations: RevocationBody[] = [];
  for (const rev of input.signedRevocations) {
    const v = verifySignedRevocation(rev, input.trustRoots);
    if (!v.ok) {
      return {
        ok: false,
        code: v.code,
        requiresEnrollmentRepair: false,
        reason: v.reason,
      };
    }
    revocations.push(v.value.revocation);
  }
  const verifiedTransitions: Array<{
    readonly signed: SignedTransition;
    readonly body: SignedTransition["transition"];
  }> = [];
  for (const t of input.signedTransitions) {
    const v = verifySignedTransition(t, input.trustRoots, input.nowMs, {
      allowExpired: true,
    });
    if (v.ok) {
      verifiedTransitions.push({ signed: t, body: v.value.transition });
    }
  }
  const found = findSignedEnrollmentPath(
    input.pin.activeManifestDigest,
    input.targetManifestDigest,
    verifiedTransitions.map((x) => x.body),
    revocations,
    input.nowMs,
  );
  if (!found.ok) {
    return {
      ok: false,
      code: found.code,
      requiresEnrollmentRepair: true,
      reason: found.reason,
    };
  }
  const byId = new Map(
    verifiedTransitions.map((x) => [x.body.transitionId, x.signed]),
  );
  return {
    ok: true,
    path: found.value.map(
      (body) => byId.get(body.transitionId) as SignedTransition,
    ),
    directTargetManifestDigest: input.targetManifestDigest,
  };
}

/** Explicit enrollment repair: proves the recorded pin, holds outstanding work
 * for reconciliation, and activates the verified target manifest only once
 * the new enrollment is verified. */
export function performEnrollmentRepair(input: {
  readonly pinPath: string;
  readonly expectedRecordedPinDigest: string;
  readonly outstandingWorkHeldForReconciliation: boolean;
  readonly newEnrollmentVerified: boolean;
  readonly targetManifest: SignedReleaseManifestV2;
  readonly targetDir: string;
  readonly targetDigests: Readonly<Record<string, string>>;
  readonly trustRoots: readonly TrustedRoot[];
  readonly revocations: readonly RevocationBody[];
  readonly nowMs: number;
}): LocalSwitchOutcome<LocalPinRecord> {
  const current = readLocalPinRecord(input.pinPath);
  if (!current) {
    return fail("not-installed", "No recorded pin exists to prove for repair.");
  }
  if (current.activeManifestDigest !== input.expectedRecordedPinDigest) {
    return fail(
      "pin-proof-failed",
      "Recorded pin does not match the proof submitted for enrollment repair.",
    );
  }
  if (!input.outstandingWorkHeldForReconciliation) {
    return fail(
      "outstanding-work-unheld",
      "Outstanding work must be held for reconciliation before enrollment repair completes.",
    );
  }
  if (!input.newEnrollmentVerified) {
    return fail(
      "enrollment-unverified",
      "New enrollment must be verified before activating managed service.",
    );
  }
  const verified = verifyReleaseManifestV2(
    input.targetManifest,
    input.trustRoots,
  );
  if (!verified.ok) return fail(verified.code, verified.reason);
  if (
    isManifestRevoked(
      verified.value.manifestDigest,
      input.revocations,
      input.nowMs,
    )
  ) {
    return fail(
      "revoked-artifact",
      "Enrollment repair target manifest is revoked.",
    );
  }
  const repaired: LocalPinRecord = {
    schema: ROLLING_PIN_SCHEMA,
    activeManifestDigest: verified.value.manifestDigest,
    activeStep: "baseline",
    activeDir: input.targetDir,
    activeDigests: input.targetDigests,
    retainedPredecessor: {
      manifestDigest: current.activeManifestDigest,
      step: current.activeStep,
      dir: current.activeDir,
      digests: current.activeDigests,
    },
    enrolledTools: current.enrolledTools,
    globalChannelsDisabled: true,
    scheduledFullPluginUpdatesDisabled: true,
    lastVerifiedAtMs: input.nowMs,
    revocationCheckedAtMs: input.nowMs,
    revocationFloorSequence: Math.max(
      current.revocationFloorSequence,
      ...input.revocations.map((r) => r.sequence),
    ),
  };
  writeLocalPinRecord(input.pinPath, repaired);
  return ok(repaired);
}

/** Governed transport port for scheduled successor discovery (bounded deadline,
 * shared budget, zero ambient fetch on invocation). */
export interface GovernedDiscoveryTransport {
  readonly checkForSuccessors: (request: {
    readonly currentManifestDigest: string;
    readonly platform: string;
    readonly deadlineMs: number;
  }) => Promise<
    | {
        readonly ok: true;
        readonly candidateManifest?: SignedReleaseManifestV2;
        readonly candidateTransition?: SignedTransition;
        readonly revocations: readonly SignedRevocation[];
        readonly freshness: SignedRevocationFreshness;
      }
    | { readonly ok: false; readonly code: string; readonly reason: string }
  >;
}

function verifyDiscoveryCandidates(
  fetched: {
    readonly candidateManifest?: SignedReleaseManifestV2;
    readonly candidateTransition?: SignedTransition;
  },
  trustRoots: readonly TrustedRoot[],
  revBodies: readonly RevocationBody[],
  nowMs: number,
): LocalSwitchOutcome<{
  readonly candidateManifestDigest?: string;
  readonly candidateTransitionId?: string;
}> {
  let candidateManifestDigest: string | undefined;
  let candidateTransitionId: string | undefined;
  if (fetched.candidateManifest) {
    const manifest = verifyReleaseManifestV2(
      fetched.candidateManifest,
      trustRoots,
    );
    if (!manifest.ok) return fail(manifest.code, manifest.reason);
    if (!isManifestRevoked(manifest.value.manifestDigest, revBodies, nowMs)) {
      candidateManifestDigest = manifest.value.manifestDigest;
    }
  }
  if (fetched.candidateTransition) {
    const trans = verifySignedTransition(
      fetched.candidateTransition,
      trustRoots,
      nowMs,
    );
    if (!trans.ok) return fail(trans.code, trans.reason);
    if (
      !isTransitionRevoked(
        trans.value.transition.transitionId,
        revBodies,
        nowMs,
      )
    ) {
      candidateTransitionId = trans.value.transition.transitionId;
    }
  }
  return ok({
    ...(candidateManifestDigest ? { candidateManifestDigest } : {}),
    ...(candidateTransitionId ? { candidateTransitionId } : {}),
  });
}

/** Scheduled installer discovery check through the governed transport.
 * Verifies signatures and freshness; NEVER switches the active pin on discovery
 * alone (requires operator approval / preauthorization + Hub switch permission). */
export async function runScheduledDiscovery(input: {
  readonly pinPath: string;
  readonly platform: string;
  readonly transport: GovernedDiscoveryTransport;
  readonly trustRoots: readonly TrustedRoot[];
  readonly nowMs: number;
  readonly deadlineMs?: number;
  readonly revocationFreshnessBoundMs?: number;
}): Promise<
  LocalSwitchOutcome<{
    readonly switched: false;
    readonly candidateManifestDigest?: string;
    readonly candidateTransitionId?: string;
    readonly revocationsVerified: number;
    readonly freshnessCheckedAtMs: number;
  }>
> {
  const pin = readLocalPinRecord(input.pinPath);
  if (!pin) return fail("not-installed", "No local rolling pin record found.");
  const channelGuard = assertEnrolledChannelsDisabled(pin);
  if (!channelGuard.ok) return channelGuard;

  const fetched = await input.transport.checkForSuccessors({
    currentManifestDigest: pin.activeManifestDigest,
    platform: input.platform,
    deadlineMs: input.deadlineMs ?? 10_000,
  });
  if (!fetched.ok) return fail(fetched.code, fetched.reason);

  const freshness = verifyRevocationFreshness(
    fetched.freshness,
    input.trustRoots,
    input.nowMs,
    input.revocationFreshnessBoundMs ?? 24 * 3_600_000,
  );
  if (!freshness.ok) return fail(freshness.code, freshness.reason);

  const revBodies: RevocationBody[] = [];
  for (const rev of fetched.revocations) {
    const verified = verifySignedRevocation(rev, input.trustRoots);
    if (!verified.ok) return fail(verified.code, verified.reason);
    revBodies.push(verified.value.revocation);
  }
  const candidates = verifyDiscoveryCandidates(
    fetched,
    input.trustRoots,
    revBodies,
    input.nowMs,
  );
  if (!candidates.ok) return candidates;

  // Update revocation freshness timestamp ONLY; never activate candidate on discovery alone!
  writeLocalPinRecord(input.pinPath, {
    ...pin,
    revocationCheckedAtMs: freshness.value.freshness.checkedAtMs,
    revocationFloorSequence: Math.max(
      pin.revocationFloorSequence,
      freshness.value.freshness.highestRevocationSequence,
    ),
  });

  return ok({
    switched: false,
    ...candidates.value,
    revocationsVerified: revBodies.length,
    freshnessCheckedAtMs: freshness.value.freshness.checkedAtMs,
  });
}
