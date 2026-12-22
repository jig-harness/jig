// Scope: whether a signed file of a rolling upgrade is believed: its shape, its
// signature by a pinned key, and what its contents must prove.
import { canonicalDigest } from "../effect-journal.ts";
import { hostAt, sameKind } from "./combination.ts";
import {
  type ComponentName,
  FRESHNESS_SCHEMA,
  type HostSet,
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
  type TransitionEdge,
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

/** What every installation runs. The front, a poller and the plugins may be
 * absent, and a step then says so. */
const REQUIRED = ["hub", "app", "dispatcher", "harness"] as const;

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
    ({ component, toolId }) => `${component}/${toolId ?? ""}`,
  );
  if (new Set(names).size !== names.length)
    return refuse("invalid-artifact", "it lists a component twice");
  const missing = REQUIRED.find(
    (name) => !manifest.components.some(({ component }) => component === name),
  );
  if (missing) return refuse("invalid-artifact", `it lists no ${missing}`);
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

/** Whether a host of any kind gets another dispatcher. */
const changesDispatcher = (from: TransitionStep, to: TransitionStep) =>
  from.hosts.some((host) => hostAt(to, host)?.dispatcher !== host.dispatcher);

/** Whether a kind of host has nowhere to go, or comes from nowhere. A tool or a
 * poller is added to a host, or taken away, outside of a rollout. */
const losesHost = (one: TransitionStep, other: TransitionStep) =>
  one.hosts.some((host) => !hostAt(other, host));

/** Whether an edge asks for what it changes: another Hub takes a handover, with
 * the hosts left as they are, and another dispatcher takes a drained host. */
function moveProblem(
  { requiresDrain, requiresHubHandover }: TransitionEdge,
  from: TransitionStep,
  to: TransitionStep,
): string | undefined {
  if ((from.hub !== to.hub) !== requiresHubHandover)
    return requiresHubHandover
      ? "asks for a Hub handover and changes no Hub"
      : "changes the Hub without a handover";
  if (losesHost(from, to) || losesHost(to, from))
    return "does not lead each kind of host to one of the same kind";
  if (
    requiresHubHandover &&
    canonicalDigest(from.hosts) !== canonicalDigest(to.hosts)
  )
    return "changes the Hub and its hosts at once";
  return changesDispatcher(from, to) && !requiresDrain
    ? "changes the dispatcher of a host that is not drained"
    : undefined;
}

/** What the evidence of one edge lacks. */
const unproven = (
  { direction, exercised, readableBothWays }: TransitionEdge,
  { reverseAgainstTargetState }: Transition["evidence"],
): string | undefined => {
  if (!exercised) return "was not exercised";
  if (direction === "reverse" && !reverseAgainstTargetState)
    return "was not tested against what the newer release wrote";
  return readableBothWays ? undefined : "is not readable in both directions";
};

function edgeProblem({
  steps,
  edges,
  evidence,
}: Transition): string | undefined {
  const named = new Map(steps.map((step) => [step.step, step]));
  for (const edge of edges) {
    const [from, to] = [named.get(edge.fromStep), named.get(edge.toStep)];
    const problem =
      from && to && from !== to
        ? (unproven(edge, evidence) ?? moveProblem(edge, from, to))
        : "is not between two of its steps";
    if (problem) return `${edge.fromStep} to ${edge.toStep} ${problem}`;
  }
  return undefined;
}

/** The first step that the forward edges do not lead to from the first one. The
 * last step is where the target release runs, so it must be among them. */
function unreachable({ steps, edges }: Transition): string | undefined {
  const reached = new Set(steps.slice(0, 1).map(({ step }) => step));
  // A set visits what is added to it on the way.
  for (const from of reached)
    for (const { fromStep, toStep, direction } of edges)
      if (fromStep === from && direction === "forward") reached.add(toStep);
  return steps.find(({ step }) => !reached.has(step))?.step;
}

function evidenceProblem(transition: Transition): string | undefined {
  const { steps, evidence, platforms } = transition;
  const names = new Set(steps.map(({ step }) => step));
  if (names.size !== steps.length) return "it lists a step twice";
  const untested = steps.find(
    ({ step }) => !evidence.stepsExercised.includes(step),
  );
  if (untested) return `step ${untested.step} was not exercised`;
  const missing = REQUIRED_EVIDENCE.find((name) => !evidence[name]);
  if (missing) return `the evidence lacks ${missing}`;
  const platform = platforms.find((p) => !evidence.platforms.includes(p));
  if (platform) return `it was not tested on ${platform}`;
  const cut = unreachable(transition);
  if (cut) return `no forward edges lead to step ${cut}`;
  // A host moves to the one set of its kind.
  const unclear = steps.find(({ hosts }) =>
    hosts.some((host, at) => hosts.slice(0, at).some((o) => sameKind(o, host))),
  );
  if (unclear)
    return `step ${unclear.step} lists two sets for one kind of host`;
  return edgeProblem(transition);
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

interface Named {
  readonly component: ComponentName;
  readonly digest: string;
  readonly toolId?: string;
}

/** The packages of a host, each plugin with the tool it is for. */
const hostPackages = (host: HostSet): readonly Named[] => [
  { component: "dispatcher", digest: host.dispatcher },
  { component: "harness", digest: host.harness },
  ...(host.integration
    ? [{ component: "integration", digest: host.integration } as const]
    : []),
  ...Object.entries(host.plugins).map(([toolId, digest]) => ({
    component: "plugin" as const,
    digest,
    toolId,
  })),
];

const stepPackages = (step: TransitionStep): readonly Named[] => [
  { component: "hub", digest: step.hub },
  { component: "app", digest: step.app },
  ...(step.front ? [{ component: "front", digest: step.front } as const] : []),
  ...step.hosts.flatMap(hostPackages),
];

/** A plugin that a release lists for one tool is not that of another tool. One
 * that it lists for no tool is the same for each. */
const isListed = (
  { component, digest, toolId }: ReleaseManifest["components"][number],
  named: Named,
): boolean =>
  component === named.component &&
  digest === named.digest &&
  (toolId ?? named.toolId) === named.toolId;

/** A package that a release lists and the step of that release leaves out. */
const leftOut = (
  step: TransitionStep,
  { components }: ReleaseManifest,
): string | undefined =>
  components.find(
    (listed) => !stepPackages(step).some((named) => isListed(listed, named)),
  )?.component;

/** Why a transition does not lead from one of these releases to the other. Its
 * first step runs all of the source and nothing else, its last all of the target,
 * the hosts beside them included, and what runs in between comes from one of the
 * two. */
export function releaseProblem(
  transition: Transition,
  source: VerifiedManifest,
  target: VerifiedManifest,
): string | undefined {
  const { steps } = transition;
  if (
    source.digest !== transition.sourceManifestDigest ||
    target.digest !== transition.targetManifestDigest
  )
    return "these are not the manifests of its two releases";
  for (const [step, { manifest }] of [
    [steps[0], source],
    [steps.at(-1), target],
  ] as const) {
    const absent = step && leftOut(step, manifest);
    if (absent)
      return `step ${step.step} leaves out the ${absent} that its release lists`;
  }
  for (const [at, step] of steps.entries()) {
    const own = [source.manifest, target.manifest].slice(
      at === steps.length - 1 ? 1 : 0,
      at === 0 ? 1 : 2,
    );
    const foreign = [
      ...stepPackages(step),
      ...(step.otherHosts ?? []).flatMap(hostPackages),
    ].find(
      (named) =>
        !own.some(({ components }) =>
          components.some((listed) => isListed(listed, named)),
        ),
    );
    if (foreign)
      return `${foreign.component} ${foreign.digest} of step ${step.step} is not in the release it should come from`;
  }
  return undefined;
}

export interface VerifiedRevocation {
  readonly revocation: Revocation;
  readonly digest: string;
}

export function verifyRevocation(
  input: unknown,
  roots: readonly TrustRoot[],
): Checked<VerifiedRevocation> {
  const read = SIGNED_REVOCATION(input, "revocation");
  if (!read.ok) return refuse("invalid-artifact", `not valid at ${read.at}`);
  const { revocation, signature } = read.value;
  return (
    believed(REVOCATION_SCHEMA, revocation, signature, roots) ??
    ok({ revocation, digest: canonicalDigest(revocation) })
  );
}

export interface RevocationCheck {
  readonly checkedAtMs: number;
  readonly highestSequence: number;
}

/** Whether `known` is every revocation in force. The signed statement names them
 * all with their contents, so a list that lost one or holds another body is
 * refused, as is a statement older than the last one that was accepted. */
export function verifyFreshness(
  input: unknown,
  known: readonly Revocation[],
  roots: readonly TrustRoot[],
  {
    nowMs,
    maxAgeMs,
    last,
  }: { nowMs: number; maxAgeMs: number; last: RevocationCheck },
): Checked<RevocationCheck> {
  const read = SIGNED_FRESHNESS(input, "freshness");
  if (!read.ok) return refuse("invalid-artifact", `not valid at ${read.at}`);
  const { freshness, signature } = read.value;
  const problem = believed(FRESHNESS_SCHEMA, freshness, signature, roots);
  if (problem) return problem;
  const { checkedAtMs, highestSequence, revocations } = freshness;
  if (nowMs - checkedAtMs > maxAgeMs || checkedAtMs > nowMs + CLOCK_LEEWAY_MS)
    return refuse("revocation-stale", "the revocation check is too old");
  if (highestSequence < last.highestSequence || checkedAtMs < last.checkedAtMs)
    return refuse(
      "sequence-replay",
      "a later check of the revocations was already accepted",
    );
  const held = new Map(
    known.map((body) => [body.revocationId, canonicalDigest(body)]),
  );
  const missing = revocations.find(
    ({ revocationId, digest }) => held.get(revocationId) !== digest,
  );
  const named = new Set(revocations.map(({ revocationId }) => revocationId));
  const unnamed = known.find(({ revocationId }) => !named.has(revocationId));
  const highest = Math.max(0, ...known.map(({ sequence }) => sequence));
  if (missing || highest !== highestSequence)
    return refuse(
      "incomplete-evidence",
      missing
        ? `revocation ${missing.revocationId} is missing or another one`
        : `the revocations end at ${highest}, the check at ${highestSequence}`,
    );
  if (unnamed || named.size !== revocations.length)
    return refuse(
      "incomplete-evidence",
      unnamed
        ? `the check leaves out revocation ${unnamed.revocationId}`
        : "the check names a revocation twice",
    );
  return ok({ checkedAtMs, highestSequence });
}
