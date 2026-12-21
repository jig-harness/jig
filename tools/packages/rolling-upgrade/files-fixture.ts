// Scope: two releases, the steps between them in the design's order, and their
// signed files, for the tests of a rolling upgrade.
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { strict as assert } from "node:assert";
import { canonicalDigest } from "../../../packages/protocol/src/effect-journal.ts";
import {
  COMPONENT_NAMES,
  type ComponentName,
  FRESHNESS_SCHEMA,
  readTrustRoot,
  RELEASE_MANIFEST_SCHEMA,
  type ReleaseManifest,
  type Revocation,
  REVOCATION_SCHEMA,
  signBody,
  type Transition,
  TRANSITION_SCHEMA,
  type TransitionStep,
  type TrustRoot,
} from "../../../packages/protocol/src/rolling-upgrade/index.ts";

export const NOW = 1_800_000_000_000;
export const DAY = 86_400_000;

export type PackageSet = Record<ComponentName, string>;

export const packageSet = (release: string): PackageSet =>
  Object.fromEntries(
    COMPONENT_NAMES.map((name) => [name, canonicalDigest([name, release])]),
  ) as PackageSet;

/** A host with one tool, and with the poller or without it. */
export const hostSet = (
  { dispatcher, harness, plugin }: PackageSet,
  integration?: string,
) => ({
  dispatcher,
  harness,
  plugins: { "claude-code": plugin },
  ...(integration ? { integration } : {}),
});

/** The design's rows: which packages are new at each step. */
const ROWS: readonly (readonly [string, readonly ComponentName[]])[] = [
  ["baseline", []],
  ["writer", ["hub"]],
  ["front", ["front"]],
  ["app", ["app"]],
  ["poller", ["integration"]],
  ["dispatcher", ["dispatcher"]],
  ["harness", ["harness"]],
  ["tools", ["plugin"]],
];

export function manifestOf(
  packages: PackageSet,
  sequence: number,
  schemaVersion: number,
): ReleaseManifest {
  return {
    sequence,
    manifestId: `release-${sequence}`,
    issuedAtMs: NOW - DAY,
    schemaVersion,
    hostExchangeVersions: [1, 2],
    viewerExchangeVersions: [1],
    platforms: ["linux-x64"],
    components: COMPONENT_NAMES.map((component) => ({
      component,
      version: `1.${sequence}.0`,
      digest: packages[component],
    })),
  };
}

export function stepsBetween(
  source: PackageSet,
  target: PackageSet,
  schemaVersions: readonly number[],
): TransitionStep[] {
  const running = { ...source };
  return ROWS.map(([step, moved]) => {
    for (const name of moved) running[name] = target[name];
    const { hub, app, front, integration } = running;
    return {
      ...{ step, hub, app, front },
      // Only one host of a fleet runs the poller.
      hosts: [hostSet(running, integration), hostSet(running)],
      hostExchangeVersions: [1, 2],
      viewerExchangeVersions: [1],
      schemaVersions,
      // Old hosts were tested beside each step on the way, and the last step
      // is the target release alone.
      otherHosts: ["baseline", "tools"].includes(step)
        ? []
        : [
            hostSet(source, source.integration),
            hostSet(source, target.integration),
            hostSet(source),
          ],
    };
  });
}

export function transitionOf(
  source: ReleaseManifest,
  target: ReleaseManifest,
  steps: TransitionStep[],
  sequence = target.sequence,
): Transition {
  return {
    transitionId: `transition-${sequence}`,
    sequence,
    sourceManifestDigest: canonicalDigest(source),
    targetManifestDigest: canonicalDigest(target),
    steps,
    edges: steps.slice(1).map(({ step }, at) => ({
      fromStep: steps[at]?.step ?? "",
      toStep: step,
      direction: "forward" as const,
      requiresDrain: step === "dispatcher",
      requiresHubHandover: step === "writer",
      exercised: true,
      readableBothWays: true,
    })),
    operations: { "host.hello": 2 },
    platforms: ["linux-x64"],
    evidence: {
      stepsExercised: steps.map(({ step }) => step),
      oldAndNewHostsTogether: true,
      cachedAppsAgainstLaterSteps: true,
      directClients: true,
      toolsMovedSeparately: true,
      operatorRace: true,
      offlinePinChange: true,
      harnessSwitchDuringAttempt: true,
      substitutedBinaryRejected: true,
      expiredSessionRejected: true,
      reverseAgainstTargetState: false,
      engines: ["sqlite"],
      platforms: ["linux-x64"],
      externalDependencies: [],
    },
    issuedAtMs: NOW - DAY,
    expiresAtMs: NOW + 7 * DAY,
    recoveryPaths: [{ kind: "repair-forward", description: "a newer release" }],
  };
}

/** A release key, its pinned root and a signature on any file. */
export function releaseKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const read = readTrustRoot(
    publicKey.export({ format: "pem", type: "spki" }).toString(),
  );
  assert(read.ok);
  const root: TrustRoot = read.root;
  const key: KeyObject = privateKey;
  return {
    key,
    root,
    manifest: (manifest: ReleaseManifest) => ({
      schema: RELEASE_MANIFEST_SCHEMA,
      manifest,
      signature: signBody(RELEASE_MANIFEST_SCHEMA, manifest, key),
    }),
    transition: (transition: Transition) => ({
      schema: TRANSITION_SCHEMA,
      transition,
      signature: signBody(TRANSITION_SCHEMA, transition, key),
    }),
    revocation: (revocation: Revocation) => ({
      schema: REVOCATION_SCHEMA,
      revocation,
      signature: signBody(REVOCATION_SCHEMA, revocation, key),
    }),
    freshness(revocations: readonly Revocation[], checkedAtMs = NOW) {
      const freshness = {
        checkedAtMs,
        highestSequence: Math.max(0, ...revocations.map((r) => r.sequence)),
        revocations: revocations.map((revocation) => ({
          revocationId: revocation.revocationId,
          digest: canonicalDigest(revocation),
        })),
      };
      return {
        schema: FRESHNESS_SCHEMA,
        freshness,
        signature: signBody(FRESHNESS_SCHEMA, freshness, key),
      };
    },
  };
}

export const revocationOf = (
  sequence: number,
  named: Partial<
    Pick<Revocation, "manifestDigests" | "componentDigests" | "transitionIds">
  >,
): Revocation => ({
  revocationId: `revocation-${sequence}`,
  sequence,
  manifestDigests: [],
  componentDigests: [],
  transitionIds: [],
  reason: "found broken",
  issuedAtMs: NOW,
  ...named,
});
