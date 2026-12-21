// Scope: whether a signed file of a rolling upgrade is believed: its shape, its
// signature by a pinned key, and what its contents must prove.
import { canonicalDigest } from "../effect-journal.ts";
import {
  FRESHNESS_SCHEMA,
  RELEASE_MANIFEST_SCHEMA,
  type ReleaseManifest,
  type Revocation,
  REVOCATION_SCHEMA,
  SIGNED_FRESHNESS,
  SIGNED_MANIFEST,
  SIGNED_REVOCATION,
  SIGNED_TRANSITION,
  type Transition,
  TRANSITION_SCHEMA,
  type TransitionStep,
} from "./schemas.ts";
import { signatureProblem, type TrustRoot } from "./signature.ts";

export type FileProblem =
  | "invalid-artifact"
  | "untrusted-key"
  | "invalid-signature"
  | "expired-transition"
  | "incomplete-evidence"
  | "revocation-stale"
  | "sequence-replay";

export type Checked<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: FileProblem;
      readonly reason: string;
    };

/** How far a signer's clock may run ahead of this machine's. */
const CLOCK_LEEWAY_MS = 60_000;

const ok = <T>(value: T): Checked<T> => ({ ok: true, value });
const refuse = (code: FileProblem, reason: string): Checked<never> => ({
  ok: false,
  code,
  reason,
});

function believed(
  schema: string,
  body: unknown,
  signature: Parameters<typeof signatureProblem>[2],
  roots: readonly TrustRoot[],
): Checked<never> | undefined {
  const problem = signatureProblem(schema, body, signature, roots);
  return problem && refuse(problem, `${schema}: ${problem}`);
}

export interface VerifiedManifest {
  readonly manifest: ReleaseManifest;
  readonly digest: string;
}

export function verifyManifest(
  input: unknown,
  roots: readonly TrustRoot[],
): Checked<VerifiedManifest> {
  const read = SIGNED_MANIFEST(input, "manifest");
  if (!read.ok) return refuse("invalid-artifact", `not valid at ${read.at}`);
  const { manifest, signature } = read.value;
  const problem = believed(RELEASE_MANIFEST_SCHEMA, manifest, signature, roots);
  if (problem) return problem;
  const names = manifest.components.map(
    ({ component, platform, toolId }) =>
      `${component}/${platform ?? ""}/${toolId ?? ""}`,
  );
  if (new Set(names).size !== names.length)
    return refuse("invalid-artifact", "it lists a component twice");
  return ok({ manifest, digest: canonicalDigest(manifest) });
}

/** What the evidence must have covered. A release without it is installed with
 * every host drained, which needs no transition. */
const REQUIRED_EVIDENCE = [
  "oldAndNewHostsTogether",
  "cachedAppsAgainstLaterSteps",
  "directClients",
  "toolsMovedSeparately",
  "operatorRace",
  "offlinePinChange",
  "harnessSwitchDuringAttempt",
  "substitutedBinaryRejected",
  "expiredSessionRejected",
] as const;

function edgeProblem(
  { edges, evidence }: Transition,
  names: ReadonlySet<string>,
): string | undefined {
  for (const { fromStep, toStep, direction, readableBothWays } of edges) {
    const edge = `${fromStep} to ${toStep}`;
    if (!names.has(fromStep) || !names.has(toStep) || fromStep === toStep)
      return `${edge} is not between two of its steps`;
    if (direction === "reverse" && !evidence.reverseAgainstTargetState)
      return `${edge} was not tested against what the newer release wrote`;
    if (!readableBothWays) return `${edge} is not readable in both directions`;
  }
  return undefined;
}

function evidenceProblem(transition: Transition): string | undefined {
  const { steps, evidence } = transition;
  const names = new Set(steps.map(({ step }) => step));
  if (names.size !== steps.length) return "it lists a step twice";
  const untested = steps.find(
    ({ step }) => !evidence.stepsExercised.includes(step),
  );
  if (untested) return `step ${untested.step} was not exercised`;
  const missing = REQUIRED_EVIDENCE.find((name) => !evidence[name]);
  return missing
    ? `the evidence lacks ${missing}`
    : edgeProblem(transition, names);
}

export interface VerifiedTransition {
  readonly transition: Transition;
  readonly digest: string;
}

/** A transition whose sequence is above `floor`, the highest one accepted. */
export function verifyTransition(
  input: unknown,
  roots: readonly TrustRoot[],
  nowMs: number,
  floor = 0,
): Checked<VerifiedTransition> {
  const read = SIGNED_TRANSITION(input, "transition");
  if (!read.ok) return refuse("invalid-artifact", `not valid at ${read.at}`);
  const { transition, signature } = read.value;
  const problem = believed(TRANSITION_SCHEMA, transition, signature, roots);
  if (problem) return problem;
  const { issuedAtMs, expiresAtMs, sequence } = transition;
  if (expiresAtMs <= issuedAtMs || issuedAtMs > nowMs + CLOCK_LEEWAY_MS)
    return refuse("invalid-artifact", "its dates cannot be right");
  if (nowMs >= expiresAtMs)
    return refuse("expired-transition", "the transition has expired");
  if (sequence <= floor)
    return refuse(
      "sequence-replay",
      `sequence ${sequence} is not above ${floor}`,
    );
  const gap = evidenceProblem(transition);
  if (gap) return refuse("incomplete-evidence", gap);
  return ok({ transition, digest: canonicalDigest(transition) });
}

type Listed = Pick<ReleaseManifest, "components">;

function stepPackages(step: TransitionStep): readonly string[] {
  const { hub, app, front, otherHosts = [] } = step;
  return [
    ...[`hub ${hub}`, `app ${app}`, `front ${front}`],
    ...[step, ...otherHosts].flatMap((host) => [
      `dispatcher ${host.dispatcher}`,
      `harness ${host.harness}`,
      `integration ${host.integration}`,
      ...[host.plugin, ...Object.values(host.toolPlugins ?? {})].map(
        (plugin) => `plugin ${plugin}`,
      ),
    ]),
  ].filter((name) => !name.endsWith(" absent-optional"));
}

/** The first package of a step that neither release lists. A transition moves
 * between two releases, so it may name nothing else. */
export function foreignPackage(
  { steps }: Transition,
  source: Listed,
  target: Listed,
): string | undefined {
  const listed = new Set(
    [...source.components, ...target.components].map(
      ({ component, digest }) => `${component} ${digest}`,
    ),
  );
  for (const step of steps) {
    const foreign = stepPackages(step).find((name) => !listed.has(name));
    if (foreign) return `${foreign} of step ${step.step}`;
  }
  return undefined;
}

export function verifyRevocation(
  input: unknown,
  roots: readonly TrustRoot[],
): Checked<Revocation> {
  const read = SIGNED_REVOCATION(input, "revocation");
  if (!read.ok) return refuse("invalid-artifact", `not valid at ${read.at}`);
  const { revocation, signature } = read.value;
  return (
    believed(REVOCATION_SCHEMA, revocation, signature, roots) ?? ok(revocation)
  );
}

export interface RevocationCheck {
  readonly checkedAtMs: number;
  readonly highestSequence: number;
}

/** Whether `known` is every revocation in force. The signed statement names them
 * all, so a list that lost one, or a statement older than `floor`, is refused. */
export function verifyFreshness(
  input: unknown,
  known: readonly Pick<Revocation, "revocationId" | "sequence">[],
  roots: readonly TrustRoot[],
  {
    nowMs,
    maxAgeMs,
    floor,
  }: { nowMs: number; maxAgeMs: number; floor: number },
): Checked<RevocationCheck> {
  const read = SIGNED_FRESHNESS(input, "freshness");
  if (!read.ok) return refuse("invalid-artifact", `not valid at ${read.at}`);
  const { freshness, signature } = read.value;
  const problem = believed(FRESHNESS_SCHEMA, freshness, signature, roots);
  if (problem) return problem;
  const { checkedAtMs, highestSequence, revocationIds } = freshness;
  if (nowMs - checkedAtMs > maxAgeMs || checkedAtMs > nowMs + CLOCK_LEEWAY_MS)
    return refuse("revocation-stale", "the revocation check is too old");
  if (highestSequence < floor)
    return refuse(
      "sequence-replay",
      `it ends at ${highestSequence}, below ${floor}`,
    );
  const held = new Set(known.map(({ revocationId }) => revocationId));
  const missing = revocationIds.find((id) => !held.has(id));
  const highest = Math.max(0, ...known.map(({ sequence }) => sequence));
  if (missing !== undefined || highest !== highestSequence)
    return refuse(
      "incomplete-evidence",
      missing === undefined
        ? `the revocations end at ${highest}, the check at ${highestSequence}`
        : `revocation ${missing} is missing`,
    );
  return ok({ checkedAtMs, highestSequence });
}
