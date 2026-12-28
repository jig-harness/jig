// Scope: what a person sees of a rolling upgrade: the rollout, this Hub, each
// host and the next safe thing to do. A caller who may see only some hosts gets
// their rows, and every count is made from those rows. What a person wrote or
// decided about the whole fleet can name a host, so that caller does not get it.
import type { RolloutStatus } from "@jig/protocol/rolling-upgrade-viewer";
import type { RecoveredHubStorage } from "../storage/recovered.ts";
import { type FleetHost, serves } from "../storage/rollout-fleet.ts";

export type RolloutSnapshot = NonNullable<
  ReturnType<RecoveredHubStorage["rolloutSnapshot"]>
>;
type Row = RolloutStatus["installations"][number];

const NEXT: Readonly<Record<Row["state"], string>> = {
  current: "Reserve it for its next step",
  target: "Nothing",
  switching: "Wait for the machine to report its packages",
  held: "Its permission ran out unreported. Start Jig on the machine, or release it",
  unlisted: "Install the packages of a listed step. It gets no work until then",
  revoked: "Install a release that is not revoked. It gets no work until then",
  unreachable: "Start Jig on the machine, or leave it behind when you finish",
  unreported: "Restart Jig on the machine with rollouts switched on",
};

function stateOf(
  host: FleetHost,
  { transition, nowMs }: RolloutSnapshot,
): Row["state"] {
  const { held, set, revoked, present, steps, tested } = host;
  if (revoked) return "revoked";
  if (held)
    return held.status === "permitted" && held.expiresAtMs <= nowMs
      ? "held"
      : "switching";
  if (!present) return "unreachable";
  if (!set) return "unreported";
  if (!transition) return "current";
  if (!tested) return "unlisted";
  const last = transition.steps.at(-1)?.step;
  return steps.some(({ step }) => step === last) ? "target" : "current";
}

function rowOf(
  host: FleetHost,
  snapshot: RolloutSnapshot,
): Omit<Row, "attempts"> {
  const { enrollment, installed, lastContactAtMs, steps } = host;
  const state = stateOf(host, snapshot);
  return {
    hostId: enrollment.hostId,
    label: enrollment.label,
    platform: installed?.platform ?? null,
    state,
    packages: installed
      ? {
          dispatcher: installed.dispatcher,
          harness: installed.harness,
          ...(installed.integration
            ? { integration: installed.integration }
            : {}),
          ...Object.fromEntries(
            Object.entries(installed.plugins).map(([tool, digest]) => [
              `plugin:${tool}`,
              digest,
            ]),
          ),
        }
      : {},
    step: steps.at(-1)?.step ?? null,
    lastContactAtMs: lastContactAtMs ?? null,
    nextAction: NEXT[state],
  };
}

function nextOf({
  state,
  handover,
  transition,
  nowMs,
}: RolloutSnapshot): string {
  // Until then no host gets new work, whatever else the rollout waits for.
  if (transition && transition.expiresAtMs <= nowMs)
    return "The transition has expired. Finish the rollout, with --leave for each machine that stays behind";
  if (transition && (state.revocationsDueMs ?? 0) <= nowMs)
    return "The last check of the revocations is too old. Add a newer freshness statement";
  switch (state.state) {
    case "idle":
      return "Add a transition and start it when a release is ready";
    case "paused":
      return "Resume it when the reason for the pause is gone";
    case "halted":
      return "Find out why it halted. Then resume it, or go back along a reverse step";
    case "active":
      return handover
        ? `Replace the hub with the package of ${handover.toStep}, or abort the handover`
        : `Move the next machine or the hub, up to ${transition?.steps.at(-1)?.step}`;
  }
}

/** What a Hub without any rollout answers. */
export const emptyStatus = (
  hubDigest: string,
  configured: boolean,
): RolloutStatus => ({
  generation: 0,
  state: configured ? "idle" : "off",
  transitionId: null,
  approval: null,
  overlapEndsAtMs: null,
  revocationsCheckedAtMs: null,
  hub: { digest: hubDigest, step: null },
  handover: null,
  stoppedBecause: null,
  unavailable: 0,
  upgraded: 0,
  installations: [],
  nextAction: configured
    ? "Add the signed files of a release and a transition to it"
    : "Configure a release key to use rolling upgrades",
});

export function statusOf(
  snapshot: RolloutSnapshot,
  /** The hosts this caller may see, each with its open work that they may read.
   * Without it, the whole fleet. */
  visible?: ReadonlyMap<string, number>,
): RolloutStatus {
  const { state, transition, handover, nowMs } = snapshot;
  const fleet = snapshot.fleet.filter(
    ({ enrollment }) => !visible || visible.has(enrollment.hostId),
  );
  const installations = fleet.map((host) => ({
    ...rowOf(host, snapshot),
    attempts: visible?.get(host.enrollment.hostId) ?? host.openWork.length,
  }));
  const { approvedBy, approvedUntilMs, maxUnavailable } = state;
  return {
    generation: state.generation,
    state: state.state,
    transitionId: state.transitionId,
    approval:
      visible || approvedBy === null || approvedUntilMs === null
        ? null
        : { by: approvedBy, expiresAtMs: approvedUntilMs, maxUnavailable },
    overlapEndsAtMs: transition?.expiresAtMs ?? null,
    revocationsCheckedAtMs: state.revocationsCheckedMs,
    hub: {
      digest: state.hubDigest,
      step:
        transition?.steps.find(({ hub }) => hub === state.hubDigest)?.step ??
        null,
    },
    handover: handover ? "prepared" : null,
    stoppedBecause: visible ? null : state.because,
    unavailable: transition
      ? fleet.filter((host) => !serves(host, nowMs)).length
      : 0,
    upgraded: installations.filter((row) => row.state === "target").length,
    installations,
    nextAction: nextOf(snapshot),
  };
}
