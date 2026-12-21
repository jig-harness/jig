// Scope: the administrator's decisions on a rolling upgrade: start one, reserve
// hosts for a step, pause, resume, release a host and finish. Each compares what
// it needs in the transaction that records it, so of two operators one is
// refused. None of them installs anything (design/hub-rolling-upgrades.md).
import {
  hostAt,
  packagesOf,
  standsAt,
  type Transition,
  type TransitionEdge,
  type TransitionStep,
} from "@jig/protocol/rolling-upgrade";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  type Decision,
  first,
  type Queries,
  readQuery,
  safeInteger,
} from "./connection.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  refused,
  revokedAmong,
  revokedRollout,
  type RolloutRefusal,
  type RolloutTrust,
} from "./rollout-files.ts";
import { type FleetHost, readFleet, serves } from "./rollout-fleet.ts";
import {
  holdsHost,
  insertSwitch,
  pendingHandover,
  readAudit,
  readHandover,
  readState,
  readSwitches,
  readTransition,
  recordAudit,
  type RolloutState,
  settleHandover,
  settleSwitch,
  type Switch,
  writeState,
} from "./rollout-rows.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** How long a reserved host may take to ask for its permission. */
const RESERVATION_MS = HOUR;
/** How long the first host of a step is watched before others follow. */
const OBSERVED_MS = 15 * MINUTE;

export type AskedAt = (hostId: string) => number | undefined;

interface Acting {
  readonly actor: string;
  readonly trust: RolloutTrust;
}

export interface Running {
  readonly state: RolloutState;
  readonly transition: Transition;
}

/** The rollout under way, whatever its state, or why there is none. */
export function underWay(tx: Queries): Running | RolloutRefusal {
  const state = readState(tx);
  const transition = state && readTransition(tx, state.transitionId);
  return state && transition
    ? { state, transition }
    : refused("no rollout is under way");
}

/** Why this rollout may not move on now. */
export function standstill(
  tx: Queries,
  { state, transition }: Running,
  { revocationMaxAgeMs }: RolloutTrust,
  nowMs: number,
): RolloutRefusal | undefined {
  if (state.state !== "active")
    return refused(`the rollout is ${state.state}: ${state.because ?? ""}`);
  const revoked = revokedRollout(tx, state);
  if (revoked) return refused(revoked);
  if (transition.expiresAtMs <= nowMs)
    return refused("its transition has expired");
  if ((state.approvedUntilMs ?? 0) <= nowMs)
    return refused("its approval has run out, so resume it first");
  if ((state.revocationsCheckedMs ?? 0) + revocationMaxAgeMs <= nowMs)
    return refused(
      "the last check of the revocations is too old, so add a newer one first",
    );
  return undefined;
}

export const edgeTo = (
  { edges }: Transition,
  steps: readonly { readonly step: string }[],
  toStep: string,
): TransitionEdge | undefined =>
  edges.find(
    (edge) =>
      edge.toStep === toStep &&
      steps.some(({ step }) => step === edge.fromStep),
  );

/** Hosts that must be able to go on when a transition begins. */
function strandedHost(
  fleet: readonly FleetHost[],
  hubDigest: string,
): string | undefined {
  for (const { enrollment, set, tested, present } of fleet) {
    if (!present || tested) continue;
    return set
      ? `${enrollment.hostId} runs packages that no step lists beside Hub ${hubDigest}`
      : `${enrollment.hostId} has not reported its packages`;
  }
  return undefined;
}

/** The first host of a step is watched for a while and must complete one job
 * with its new packages before a second one follows. */
function canaryProblem(
  tx: Queries,
  toStep: string,
  switches: readonly Switch[],
  hostIds: readonly string[],
  nowMs: number,
): string | undefined {
  const [done] = switches
    .filter((s) => s.toStep === toStep && s.status === "switched")
    .toSorted((a, b) => (a.settledAtMs ?? 0) - (b.settledAtMs ?? 0));
  if (!done)
    return hostIds.length > 1 ||
      switches.some((s) => s.toStep === toStep && holdsHost(s, nowMs))
      ? "one host goes to a step first, and the others after it"
      : undefined;
  const since = done.settledAtMs ?? nowMs;
  if (since + OBSERVED_MS > nowMs)
    return `${done.hostId} went first and is watched until ${Temporal.Instant.fromEpochMilliseconds(since + OBSERVED_MS)}`;
  const job = first(
    tx,
    sql`SELECT 1 FROM attempt WHERE p='work' AND host_id=${done.hostId}
      AND granted_ms>=${since} AND terminal='completed' LIMIT 1`,
  );
  return job
    ? undefined
    : `${done.hostId} went first and has not completed a job since`;
}

/** Whether these hosts can be missed: no more than approved are out at once, and
 * another host still serves each repository. */
export function capacityProblem(
  fleet: readonly FleetHost[],
  hosts: readonly FleetHost[],
  { maxUnavailable }: RolloutState,
  announcedPause: boolean,
  nowMs: number,
): string | undefined {
  const taken = new Set(hosts);
  const serving = fleet.filter((host) => serves(host, nowMs));
  const out = fleet.filter((h) => taken.has(h) || !serving.includes(h));
  if (out.length > maxUnavailable)
    return `${out.length} hosts would be out, and ${maxUnavailable} are approved`;
  if (announcedPause) return undefined;
  const alone = hosts
    .flatMap(({ enrollment }) => enrollment.scope.repositories)
    .find(
      (repo) =>
        !serving.some(
          (host) =>
            !taken.has(host) &&
            host.enrollment.scope.repositories.includes(repo),
        ),
    );
  return alone === undefined
    ? undefined
    : `no other host would serve ${alone}. Announce the pause, and say so with --announced-pause`;
}

function hostProblem(
  tx: Queries,
  { enrollment, present, held, set, steps }: FleetHost,
  edge: TransitionEdge | undefined,
  target: TransitionStep | undefined,
  toStep: string,
): string | undefined {
  const { hostId } = enrollment;
  if (!present) return `${hostId} is not there`;
  if (held) return `${hostId} is held by reservation ${held.reservationId}`;
  if (!set) return `${hostId} has not reported its packages`;
  if (steps.some(({ step }) => step === toStep))
    return `${hostId} is at ${toStep} already`;
  if (!edge) return `no edge leads from where ${hostId} stands to ${toStep}`;
  if (edge.requiresHubHandover)
    return `${toStep} replaces the Hub, which takes a handover`;
  const packages = target && hostAt(target, set);
  return packages
    ? revokedAmong(tx, packagesOf(packages))
    : `${toStep} lists no host with the tools of ${hostId}`;
}

interface Reserve extends Acting {
  readonly reservationId: string;
  readonly toStep: string;
  readonly hostIds: readonly string[];
  readonly announcedPause: boolean;
}

/** The hosts of a batch with the edge that each takes, or why one cannot. */
function batchOf(
  tx: Queries,
  fleet: readonly FleetHost[],
  transition: Transition,
  hostIds: readonly string[],
  toStep: string,
): readonly { host: FleetHost; edge: TransitionEdge }[] | RolloutRefusal {
  const target = transition.steps.find(({ step }) => step === toStep);
  const batch: { host: FleetHost; edge: TransitionEdge }[] = [];
  for (const hostId of hostIds) {
    const host = fleet.find(({ enrollment: e }) => e.hostId === hostId);
    if (!host) return refused(`${hostId} is no enrolled dispatcher`);
    const edge = edgeTo(transition, host.steps, toStep);
    const problem = hostProblem(tx, host, edge, target, toStep);
    if (problem || !edge) return refused(problem ?? "no edge");
    batch.push({ host, edge });
  }
  return batch.length ? batch : refused("name the hosts to reserve");
}

/** Take a whole batch or none of it. */
function reserveBatch(
  tx: Queries,
  opId: string,
  input: Reserve,
  askedAt: AskedAt,
  nowMs: number,
) {
  const running = underWay(tx);
  if ("code" in running) return running;
  const still = standstill(tx, running, input.trust, nowMs);
  if (still) return still;
  if (pendingHandover(tx, nowMs)) return refused("a Hub handover is prepared");
  const { state, transition } = running;
  const { toStep, reservationId } = input;
  const hostIds = [...new Set(input.hostIds)];
  const fleet = readFleet(tx, state, transition, askedAt, nowMs);
  const batch = batchOf(tx, fleet, transition, hostIds, toStep);
  if ("code" in batch) return batch;
  const hosts = batch.map(({ host }) => host);
  // Going back must not wait for a host that did not do well.
  const forward = batch.some(({ edge }) => edge.direction === "forward");
  const generation = readSwitches(tx, { generation: state.generation });
  const problem =
    (forward && canaryProblem(tx, toStep, generation, hostIds, nowMs)) ||
    capacityProblem(fleet, hosts, state, input.announcedPause, nowMs);
  if (problem) return refused(problem);
  const expiresAtMs = nowMs + RESERVATION_MS;
  // A reservation that ran out holds nothing, but its row still names the host.
  for (const old of readSwitches(tx, "open"))
    if (hostIds.includes(old.hostId)) settleSwitch(tx, old, "released", nowMs);
  for (const { host, edge } of batch)
    insertSwitch(tx, {
      reservationId,
      hostId: host.enrollment.hostId,
      generation: state.generation,
      transitionId: transition.transitionId,
      fromStep: edge.fromStep,
      toStep,
      status: "reserved",
      boot: host.enrollment.boot,
      permissionId: null,
      expiresAtMs,
      settledAtMs: null,
    });
  recordAudit(tx, opId, nowMs, {
    action: "reserve",
    actor: input.actor,
    result: "reserved",
    evidence: {
      reservationId,
      toStep,
      hosts: hosts.map(({ enrollment }) => enrollment.hostId),
      announcedPause: input.announcedPause,
    },
  });
  return { ...changed, reservationId, expiresAtMs };
}

function startRollout(
  tx: Queries,
  opId: string,
  input: Acting & {
    readonly transitionId: string;
    readonly approvedForMs: number;
    readonly maxUnavailable: number;
  },
  askedAt: AskedAt,
  nowMs: number,
) {
  const state = readState(tx);
  const transition = readTransition(tx, input.transitionId);
  if (!state || !transition)
    return refused(`transition ${input.transitionId} is not recorded here`);
  if (state.state !== "idle")
    return refused(`${state.transitionId} is under way, so finish it first`);
  const next: RolloutState = {
    ...state,
    generation: state.generation + 1,
    state: "active",
    transitionId: transition.transitionId,
    because: null,
    approvedBy: input.actor,
    approvedUntilMs: nowMs + input.approvedForMs,
    maxUnavailable: input.maxUnavailable,
  };
  const still = standstill(tx, { state: next, transition }, input.trust, nowMs);
  if (still) return still;
  if (!transition.steps.some(({ hub }) => hub === state.hubDigest))
    return refused(`no step lists this Hub's package ${state.hubDigest}`);
  // Work must be able to go on at each host that is there.
  const fleet = readFleet(tx, next, transition, askedAt, nowMs);
  const stranded = strandedHost(fleet, state.hubDigest);
  if (stranded) return refused(stranded);
  writeState(tx, next);
  recordAudit(tx, opId, nowMs, {
    action: "start",
    actor: input.actor,
    result: "active",
    evidence: {
      transitionId: transition.transitionId,
      approvedUntilMs: next.approvedUntilMs,
      maxUnavailable: next.maxUnavailable,
    },
  });
  return { ...changed, generation: next.generation };
}

/** A rollout ends when the Hub and its hosts are at one end of the transition:
 * all of them upgraded, or all of them back. A Hub that neither end lists came
 * from outside it, and then the operator leaves every host as it is. */
function finishRollout(
  tx: Queries,
  opId: string,
  {
    actor,
    leave,
    compatible,
  }: {
    readonly actor: string;
    readonly leave: readonly string[];
    /** Dispatcher packages that this Hub's configuration names. */
    readonly compatible: ReadonlySet<string>;
  },
  askedAt: AskedAt,
  nowMs: number,
) {
  const running = underWay(tx);
  if ("code" in running) return running;
  const { state, transition } = running;
  const handover = readHandover(tx);
  if (pendingHandover(tx, nowMs)) return refused("a Hub handover is prepared");
  const fleet = readFleet(tx, state, transition, askedAt, nowMs);
  const taken = fleet.find(({ held }) => held);
  if (taken?.held)
    return refused(
      `${taken.enrollment.hostId} is held by reservation ${taken.held.reservationId}`,
    );
  const counted = fleet.filter(
    ({ enrollment }) => !leave.includes(enrollment.hostId),
  );
  const ends = [transition.steps.at(-1), transition.steps[0]].filter(
    (step) => step?.hub === state.hubDigest,
  );
  const end = ends.find(
    (step) =>
      step &&
      counted.every(
        ({ set }) =>
          set && standsAt({ ...transition, steps: [step] }, set).length > 0,
      ),
  );
  if (!end && (ends.length || counted.length)) {
    const goal = ends[0];
    const behind = counted
      .filter(
        ({ set }) =>
          !goal ||
          !set ||
          !standsAt({ ...transition, steps: [goal] }, set).length,
      )
      .map(({ enrollment }) => enrollment.hostId);
    return refused(
      goal
        ? `not at ${goal.step} yet: ${behind.join(", ")}. A host that stays behind is named with --leave`
        : "no step lists this Hub. Name every host with --leave to end the rollout as it is",
    );
  }
  // The transition admits its own packages, and it ends here.
  const unnamed = fleet.find(
    ({ set }) => set && !compatible.has(set.dispatcher),
  );
  if (unnamed?.set)
    return refused(
      `${unnamed.enrollment.hostId} could not sign in afterwards: add ${unnamed.set.dispatcher.slice("sha256:".length)} to compatiblePackageDigests and restart the Hub first`,
    );
  if (handover) settleHandover(tx, handover, "aborted", nowMs);
  writeState(tx, {
    ...state,
    state: "idle",
    transitionId: null,
    because: null,
    approvedBy: null,
    approvedUntilMs: null,
  });
  const step = end?.step ?? null;
  recordAudit(tx, opId, nowMs, {
    action: "finish",
    actor,
    result: step ?? "left",
    evidence: { transitionId: transition.transitionId, left: leave },
  });
  return { ...changed, step };
}

export function rolloutOperations(
  mutate: RecoveryMutation,
  read: Queries,
  askedAt: AskedAt,
  now: () => number,
) {
  const clock = () => safeInteger(now(), "Hub clock");
  /** One decision on the rollout under way, at the Hub's time. */
  const decide = <Result extends Decision>(
    run: (tx: Queries, opId: string, nowMs: number) => Result,
  ) => mutate("directory", ["work"], (tx, opId) => run(tx, opId, clock()));

  return {
    startRollout: (input: Parameters<typeof startRollout>[2]) =>
      decide((tx, opId, nowMs) =>
        startRollout(tx, opId, input, askedAt, nowMs),
      ),

    reserveHosts: (input: Reserve) =>
      decide((tx, opId, nowMs) =>
        reserveBatch(tx, opId, input, askedAt, nowMs),
      ),

    finishRollout: (input: Parameters<typeof finishRollout>[2]) =>
      decide((tx, opId, nowMs) =>
        finishRollout(tx, opId, input, askedAt, nowMs),
      ),

    /** Stop further switches and handovers. Work goes on where it is allowed. */
    pauseRollout: ({ actor, because }: { actor: string; because: string }) =>
      decide((tx, opId, nowMs) => {
        const running = underWay(tx);
        if ("code" in running) return running;
        writeState(tx, { ...running.state, state: "paused", because });
        recordAudit(tx, opId, nowMs, {
          action: "pause",
          actor,
          result: "paused",
          evidence: { because },
        });
        return changed;
      }),

    /** Approve going on, after a pause, a halt or an approval that ran out. */
    resumeRollout: ({
      actor,
      because,
      approvedForMs,
    }: {
      actor: string;
      because: string;
      approvedForMs: number;
    }) =>
      decide((tx, opId, nowMs) => {
        const running = underWay(tx);
        if ("code" in running) return running;
        const { state } = running;
        const revoked = revokedRollout(tx, state);
        if (revoked) return refused(revoked);
        const approvedUntilMs = nowMs + approvedForMs;
        writeState(tx, {
          ...state,
          state: "active",
          because: null,
          approvedBy: actor,
          approvedUntilMs,
        });
        recordAudit(tx, opId, nowMs, {
          action: "resume",
          actor,
          result: "active",
          evidence: { because, was: state.state, approvedUntilMs },
        });
        return { ...changed, approvedUntilMs };
      }),

    /** Give up a host's reservation without saying what became of its switch. The
     * host's own report says that when it comes back. While a permission lasts
     * the host may still use it, so nobody gets its place before that. */
    releaseSwitch: ({ actor, hostId }: { actor: string; hostId: string }) =>
      decide((tx, opId, nowMs) => {
        const held = readSwitches(tx, "open").find((s) => s.hostId === hostId);
        if (!held) return refused(`${hostId} is not reserved`);
        if (held.status === "permitted" && held.expiresAtMs > nowMs)
          return refused(
            `${hostId} may still switch until ${Temporal.Instant.fromEpochMilliseconds(held.expiresAtMs)}`,
          );
        settleSwitch(tx, held, "released", nowMs);
        recordAudit(tx, opId, nowMs, {
          action: "release-host",
          actor,
          result: "released",
          evidence: {
            hostId,
            reservationId: held.reservationId,
            was: held.status,
          },
        });
        return changed;
      }),

    /** The rollout and its fleet at one moment, or undefined before the first. */
    rolloutSnapshot: () =>
      readQuery(() => {
        const state = readState(read);
        if (!state) return undefined;
        const nowMs = clock();
        const transition = readTransition(read, state.transitionId);
        return {
          state,
          transition,
          fleet: readFleet(read, state, transition, askedAt, nowMs),
          handover: pendingHandover(read, nowMs),
          nowMs,
        };
      }),

    rolloutAudit: (limit: number) => readQuery(() => readAudit(read, limit)),
  };
}
