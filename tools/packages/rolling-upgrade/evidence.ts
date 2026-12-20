// Scope: builds signed ReleaseManifestV2, SignedTransition, SignedRevocation,
// and SignedRevocationFreshness artifacts from real package build outputs,
// enumerating the rolling-upgrade intermediate states and test evidence.
import type { KeyObject } from "node:crypto";
import {
  type ComponentManifestEntry,
  COMPONENT_RELEASE_LINE,
  type ComponentName,
  digestCanonical,
  type ExcludedDependency,
  type PermittedRecoveryPath,
  type ReleaseManifestV2,
  RELEASE_MANIFEST_V2_SCHEMA,
  type RevocationBody,
  type RevocationFreshnessBody,
  REVOCATION_FRESHNESS_SCHEMA,
  signArtifact,
  type SignedReleaseManifestV2,
  type SignedRevocation,
  type SignedRevocationFreshness,
  type SignedTransition,
  SIGNED_REVOCATION_SCHEMA,
  SIGNED_TRANSITION_SCHEMA,
  type StorageEngine,
  type StepComponentValue,
  type TransitionBody,
  type TransitionEdge,
  type TransitionEvidence,
  type TransitionStepState,
} from "../../../packages/protocol/src/rolling-upgrade/index.ts";

export interface ComponentBuildSpec {
  readonly component: ComponentName;
  readonly version: string;
  readonly digest: string;
  readonly platform?: string;
  readonly toolId?: string;
  readonly optional?: boolean;
  readonly schemaVersion?: number;
  readonly interfaceVersions: Readonly<Record<string, number>>;
  readonly requiresOperations?: readonly string[];
}

export interface BuildManifestOptions {
  readonly sequence: number;
  readonly manifestId: string;
  readonly issuedAtMs: number;
  readonly protocolContractDigest: string;
  readonly schemaVersion: number;
  readonly viewerExchangeVersions: readonly number[];
  readonly hostExchangeVersions: readonly number[];
  readonly platforms: readonly string[];
  readonly components: readonly ComponentBuildSpec[];
  readonly excludedDependencies?: readonly ExcludedDependency[];
  readonly signingKey: KeyObject | string;
}

/** Signs a ReleaseManifestV2 from measured component build artifacts. */
export function buildSignedManifestV2(options: BuildManifestOptions): {
  readonly signed: SignedReleaseManifestV2;
  readonly manifestDigest: string;
} {
  const components: ComponentManifestEntry[] = options.components.map(
    (spec) => ({
      component: spec.component,
      releaseLine: COMPONENT_RELEASE_LINE[spec.component],
      version: spec.version,
      digest: spec.digest,
      protocolContractDigest: options.protocolContractDigest,
      interfaceVersions: spec.interfaceVersions,
      optional:
        spec.optional ??
        (spec.component === "front" || spec.component === "integration"),
      ...(spec.platform !== undefined ? { platform: spec.platform } : {}),
      ...(spec.toolId !== undefined ? { toolId: spec.toolId } : {}),
      ...(spec.schemaVersion !== undefined
        ? { schemaVersion: spec.schemaVersion }
        : {}),
      ...(spec.requiresOperations !== undefined
        ? { requiresOperations: spec.requiresOperations }
        : {}),
    }),
  );
  const manifest: ReleaseManifestV2 = {
    sequence: options.sequence,
    manifestId: options.manifestId,
    issuedAtMs: options.issuedAtMs,
    protocolContractDigest: options.protocolContractDigest,
    schemaVersion: options.schemaVersion,
    viewerExchangeVersions: [...options.viewerExchangeVersions],
    hostExchangeVersions: [...options.hostExchangeVersions],
    platforms: [...options.platforms],
    components,
    excludedDependencies: [...(options.excludedDependencies ?? [])],
  };
  const signature = signArtifact(
    RELEASE_MANIFEST_V2_SCHEMA,
    manifest,
    options.signingKey,
  );
  return {
    signed: {
      schema: RELEASE_MANIFEST_V2_SCHEMA,
      manifest,
      signature,
    },
    manifestDigest: digestCanonical(manifest),
  };
}

export interface DigestSet {
  readonly hub: string;
  readonly front: StepComponentValue;
  readonly app: string;
  readonly integration: StepComponentValue;
  readonly dispatcher: string;
  readonly harness: string;
  readonly plugin: StepComponentValue;
  readonly toolPlugins?: Readonly<Record<string, StepComponentValue>>;
}

export interface BuildRollingMatrixOptions {
  readonly transitionId: string;
  readonly sequence: number;
  readonly kind?: "rolling" | "paused-incompatible";
  readonly sourceManifestDigest: string;
  readonly targetManifestDigest: string;
  readonly source: DigestSet;
  readonly target: DigestSet;
  readonly viewerExchangeVersions: readonly number[];
  readonly viewerOperationVersions: Readonly<Record<string, number>>;
  readonly hostExchangeVersions: readonly number[];
  readonly allowedSchemaVersions: readonly number[];
  readonly platforms: readonly string[];
  readonly engines: readonly StorageEngine[];
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly overlapLimitMs?: number;
  readonly includeReverseSteps?: boolean;
  readonly excludedDependencies?: readonly ExcludedDependency[];
  readonly predecessorTransitionId?: string;
  readonly signingKey: KeyObject | string;
}

/** Generates the 8-row rolling upgrade sequence from design/hub-rolling-upgrades.md:
 * baseline -> replace-writer -> replace-front -> serve-app -> move-poller ->
 * replace-dispatcher -> move-harness -> move-plugins, plus optional reverse edges
 * and simultaneous old/new host variants. */
export function buildSignedTransition(options: BuildRollingMatrixOptions): {
  readonly signed: SignedTransition;
  readonly transitionDigest: string;
} {
  const kind = options.kind ?? "rolling";
  const { source: a, target: b } = options;
  const dualHostVariants = (
    current: Pick<
      DigestSet,
      "dispatcher" | "harness" | "plugin" | "integration"
    >,
  ) => [
    {
      dispatcher: a.dispatcher,
      harness: a.harness,
      plugin: a.plugin,
      integration: a.integration,
    },
    {
      dispatcher: current.dispatcher,
      harness: current.harness,
      plugin: current.plugin,
      integration: current.integration,
    },
  ];

  const makeStep = (
    step: string,
    description: string,
    digests: DigestSet,
    withMixedHosts: boolean,
  ): TransitionStepState => ({
    step,
    description,
    hub: digests.hub,
    front: digests.front,
    app: digests.app,
    integration: digests.integration,
    dispatcher: digests.dispatcher,
    harness: digests.harness,
    plugin: digests.plugin,
    testedBrowserExchangeVersions: [...options.viewerExchangeVersions],
    testedBrowserOperationVersions: options.viewerOperationVersions,
    allowedHostExchangeVersions: [...options.hostExchangeVersions],
    allowedSchemaVersions: [...options.allowedSchemaVersions],
    ...(digests.toolPlugins ? { toolPlugins: digests.toolPlugins } : {}),
    ...(withMixedHosts
      ? { allowedHostDigests: dualHostVariants(digests) }
      : {}),
  });

  const steps: TransitionStepState[] =
    kind === "paused-incompatible"
      ? [
          makeStep(
            "baseline",
            "Source release before scheduled outage",
            a,
            false,
          ),
          makeStep(
            "target",
            "Complete target release after scheduled outage",
            b,
            false,
          ),
        ]
      : [
          makeStep("baseline", "All components on source release", a, false),
          makeStep(
            "replace-writer",
            "Replace Hub writer under fenced handover",
            { ...a, hub: b.hub },
            true,
          ),
          makeStep(
            "replace-front",
            "Replace trusted front listeners",
            { ...a, hub: b.hub, front: b.front },
            true,
          ),
          makeStep(
            "serve-app",
            "Serve target immutable dashboard assets",
            { ...a, hub: b.hub, front: b.front, app: b.app },
            true,
          ),
          makeStep(
            "move-poller",
            "Move integration runtime poller",
            {
              ...a,
              hub: b.hub,
              front: b.front,
              app: b.app,
              integration: b.integration,
            },
            true,
          ),
          makeStep(
            "replace-dispatcher",
            "Drain and replace dispatcher",
            {
              ...a,
              hub: b.hub,
              front: b.front,
              app: b.app,
              integration: b.integration,
              dispatcher: b.dispatcher,
            },
            true,
          ),
          makeStep(
            "move-harness",
            "Move shared harness while serving enrolled tools",
            {
              ...a,
              hub: b.hub,
              front: b.front,
              app: b.app,
              integration: b.integration,
              dispatcher: b.dispatcher,
              harness: b.harness,
            },
            true,
          ),
          makeStep("move-plugins", "Move enrolled tool plugins", b, true),
        ];

  const allowedSteps: TransitionEdge[] = [];
  for (let i = 0; i < steps.length - 1; i++) {
    const from = steps[i] as TransitionStepState;
    const to = steps[i + 1] as TransitionStepState;
    allowedSteps.push({
      fromStep: from.step,
      toStep: to.step,
      direction: "forward",
      requiresDrain:
        to.step === "replace-dispatcher" || kind === "paused-incompatible",
      requiresHubHandover:
        to.step === "replace-writer" || kind === "paused-incompatible",
      dualDirectionReadable: kind === "rolling",
      testedAgainstTargetState: true,
    });
    if (options.includeReverseSteps !== false && kind === "rolling") {
      allowedSteps.push({
        fromStep: to.step,
        toStep: from.step,
        direction: "reverse",
        requiresDrain:
          to.step === "replace-dispatcher" ||
          from.step === "replace-dispatcher",
        requiresHubHandover: to.step === "replace-writer",
        dualDirectionReadable: true,
        testedAgainstTargetState: true,
      });
    }
  }

  const testEvidence: TransitionEvidence = {
    matrixRowsExercised: steps.map((s) => s.step),
    simultaneousOldNewHosts: kind === "rolling",
    cachedAppsAgainstLaterRows: kind === "rolling",
    directClientsTested: true,
    separateToolsTested: true,
    absentOptionalVariants: ["front", "integration"],
    engines: [...options.engines],
    platforms: [...options.platforms],
    reverseStepsTestedAgainstTargetState:
      options.includeReverseSteps !== false && kind === "rolling",
    operatorRaceTested: kind === "rolling",
    offlinePinChangeTested: kind === "rolling",
    sharedHarnessMidAttemptTested: kind === "rolling",
    binarySubstitutionRejected: true,
    expiredSessionReplayRejected: true,
    excludedDependencies: [...(options.excludedDependencies ?? [])],
    generatedAtMs: options.issuedAtMs,
  };

  const permittedRecoveryPaths: PermittedRecoveryPath[] =
    kind === "rolling"
      ? [
          {
            kind: "reverse-transition",
            description:
              "Issue a higher-sequence successor along tested reverse steps",
            targetManifestDigest: options.sourceManifestDigest,
            fromStep: steps[steps.length - 1]?.step ?? "move-plugins",
            toStep: "baseline",
          },
          {
            kind: "verified-restore",
            description:
              "Verified restore with epoch advance and six-minute quarantine",
            targetManifestDigest: options.sourceManifestDigest,
          },
        ]
      : [
          {
            kind: "repair-forward",
            description: "Repair forward under scheduled outage controls",
            targetManifestDigest: options.targetManifestDigest,
          },
          {
            kind: "verified-restore",
            description:
              "Verified restore from pre-outage backup with epoch advance and quarantine",
            targetManifestDigest: options.sourceManifestDigest,
          },
        ];

  const transition: TransitionBody = {
    transitionId: options.transitionId,
    sequence: options.sequence,
    kind,
    sourceManifestDigest: options.sourceManifestDigest,
    targetManifestDigest: options.targetManifestDigest,
    steps,
    allowedSteps,
    operations: options.viewerOperationVersions,
    storageFormats: [...options.allowedSchemaVersions],
    platforms: [...options.platforms],
    testEvidence,
    issuedAtMs: options.issuedAtMs,
    expiresAtMs: options.expiresAtMs,
    permittedRecoveryPaths,
    ...(options.predecessorTransitionId
      ? { predecessorTransitionId: options.predecessorTransitionId }
      : {}),
    ...(options.overlapLimitMs !== undefined
      ? { overlapLimitMs: options.overlapLimitMs }
      : {}),
  };

  const signature = signArtifact(
    SIGNED_TRANSITION_SCHEMA,
    transition,
    options.signingKey,
  );
  return {
    signed: {
      schema: SIGNED_TRANSITION_SCHEMA,
      transition,
      signature,
    },
    transitionDigest: digestCanonical(transition),
  };
}

/** Signs an emergency revocation artifact overriding pins and rollout permissions. */
export function buildSignedRevocation(
  revocation: RevocationBody,
  signingKey: KeyObject | string,
): SignedRevocation {
  return {
    schema: SIGNED_REVOCATION_SCHEMA,
    revocation,
    signature: signArtifact(SIGNED_REVOCATION_SCHEMA, revocation, signingKey),
  };
}

/** Signs a revocation freshness checkpoint for connected/disconnected hosts. */
export function buildSignedRevocationFreshness(
  freshness: RevocationFreshnessBody,
  signingKey: KeyObject | string,
): SignedRevocationFreshness {
  return {
    schema: REVOCATION_FRESHNESS_SCHEMA,
    freshness,
    signature: signArtifact(REVOCATION_FRESHNESS_SCHEMA, freshness, signingKey),
  };
}
