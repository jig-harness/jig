// Scope: replacing the Hub itself in a rollout. `prepare` closes new claims and
// names the package that comes next. The next start proves that nothing came
// between: the named package after a clean stop, which leaves nothing to repeat.
// Then work goes on at once; otherwise the start waits out the quarantine.
import {
  type Transition,
  type TransitionStep,
  testedAt,
} from "@jig/protocol/rolling-upgrade";
import { changed, type Queries, safeInteger, unchanged } from "./connection.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { quarantined } from "./records.ts";
import { type RolloutTrust, refused, revokedAmong } from "./rollout-files.ts";
import { type FleetHost, readFleet } from "./rollout-fleet.ts";
import {
  type Handover,
  insertHandover,
  readHandover,
  readState,
  recordAudit,
  type RolloutState,
  settleHandover,
  writeState,
} from "./rollout-rows.ts";
import { type AskedAt, standstill, underWay } from "./rollout.ts";

/** A handover nobody carried out reopens the claims by itself. */
const PREPARED_MS = 10 * 60_000;
/** How long starts may be blocked by one Hub switch before the rollout halts. */
const BLOCKED_MS = 30_000;

/** Whether this start must wait out the quarantine, because a handover to its
 * package was prepared and is not proven to be continuous. It runs inside the
 * recovery, before the database serves. */
export function handoverUnproven(
  db: Queries,
  start:
    | { readonly hubDigest: string; readonly cleanStop: boolean }
    | undefined,
  nowMs: number,
): boolean {
  const handover = readHandover(db);
  return (
    start !== undefined &&
    handover?.targetDigest === start.hubDigest &&
    (!start.cleanStop || handover.expiresAtMs <= nowMs)
  );
}

/** The step that a Hub handover leads to from where the Hub is. */
function nextHub(
  { steps, edges }: Transition,
  { hubDigest }: RolloutState,
  toStep: string,
): TransitionStep | undefined {
  const target = steps.find(({ step }) => step === toStep);
  const from = new Set(
    steps.filter(({ hub }) => hub === hubDigest).map(({ step }) => step),
  );
  return target &&
    target.hub !== hubDigest &&
    edges.some(
      (edge) =>
        edge.requiresHubHandover &&
        edge.toStep === toStep &&
        from.has(edge.fromStep),
    )
    ? target
    : undefined;
}

/** A host whose packages were not tested beside the next Hub, whichever schema
 * version that one brings. */
const leftOut = (
  fleet: readonly FleetHost[],
  transition: Transition,
  { hub, schemaVersions }: TransitionStep,
) =>
  fleet.find(
    ({ present, set }) =>
      present &&
      !(
        set &&
        schemaVersions.some(
          (schemaVersion) =>
            testedAt(transition, { ...set, hub, schemaVersion }).length > 0,
        )
      ),
  )?.enrollment.hostId;

function prepare(
  tx: Queries,
  opId: string,
  input: {
    readonly handoverId: string;
    readonly toStep: string;
    readonly actor: string;
    readonly trust: RolloutTrust;
  },
  askedAt: AskedAt,
  nowMs: number,
) {
  const running = underWay(tx);
  if ("code" in running) return running;
  const still = standstill(tx, running, input.trust, nowMs);
  if (still) return still;
  const { state, transition } = running;
  const before = readHandover(tx);
  if (before && before.expiresAtMs > nowMs)
    return refused(`a handover to ${before.toStep} is already prepared`);
  const target = nextHub(transition, state, input.toStep);
  if (!target)
    return refused(`no handover leads from this Hub to ${input.toStep}`);
  const revoked = revokedAmong(tx, [target.hub]);
  if (revoked) return refused(revoked);
  const fleet = readFleet(tx, state, transition, askedAt, nowMs);
  const moving = fleet.find(({ held }) => held?.status === "permitted");
  if (moving) return refused(`${moving.enrollment.hostId} is about to switch`);
  const unlisted = leftOut(fleet, transition, target);
  if (unlisted)
    return refused(
      `what ${unlisted} runs was not tested beside the Hub of ${input.toStep}`,
    );
  if (before) settleHandover(tx, before, "aborted", nowMs);
  const handover: Handover = {
    handoverId: input.handoverId,
    generation: state.generation,
    transitionId: transition.transitionId,
    toStep: input.toStep,
    sourceDigest: state.hubDigest,
    targetDigest: target.hub,
    preparedAtMs: nowMs,
    expiresAtMs: nowMs + PREPARED_MS,
  };
  insertHandover(tx, handover);
  recordAudit(tx, opId, nowMs, {
    action: "prepare-handover",
    actor: input.actor,
    result: "prepared",
    evidence: { toStep: input.toStep, targetDigest: target.hub },
  });
  return { ...changed, handover };
}

/** What a start on `hubDigest` makes of the prepared handover. */
function outcomeOf(
  handover: Handover | undefined,
  hubDigest: string,
  held: boolean,
  nowMs: number,
): { readonly result: string; readonly halt?: string } {
  if (handover?.targetDigest === hubDigest) {
    const blockedMs = nowMs - handover.preparedAtMs;
    if (held)
      return {
        result: "completed-with-quarantine",
        halt: "the Hub handover was not continuous, so the Hub waited out its quarantine",
      };
    return blockedMs > BLOCKED_MS
      ? {
          result: "completed",
          halt: `the Hub handover blocked new starts for ${Math.ceil(blockedMs / 1000)} s, and ${BLOCKED_MS / 1000} s are allowed`,
        }
      : { result: "completed" };
  }
  return handover?.sourceDigest === hubDigest
    ? { result: "aborted" }
    : {
        result: "unprepared",
        halt: "this Hub's package changed without a prepared handover",
      };
}

function settle(tx: Queries, opId: string, hubDigest: string, nowMs: number) {
  const state = readState(tx);
  const handover = readHandover(tx);
  if (!state || (!handover && state.hubDigest === hubDigest)) return unchanged;
  const { result, halt } = outcomeOf(
    handover,
    hubDigest,
    quarantined(tx, nowMs),
    nowMs,
  );
  if (handover)
    settleHandover(
      tx,
      handover,
      handover.targetDigest === hubDigest ? "completed" : "aborted",
      nowMs,
    );
  // Without a rollout under way there is nothing to halt: the operator replaced
  // the Hub with every host drained, as always.
  const stops = halt !== undefined && state.state !== "idle";
  writeState(tx, {
    ...state,
    hubDigest,
    ...(stops ? { state: "halted", because: halt } : {}),
  });
  recordAudit(tx, opId, nowMs, {
    action: "hub-start",
    actor: "hub",
    result,
    evidence: { hubDigest, was: state.hubDigest },
  });
  return changed;
}

export function rolloutHandoverOperations(
  mutate: RecoveryMutation,
  askedAt: AskedAt,
  now: () => number,
) {
  const clock = () => safeInteger(now(), "Hub clock");
  return {
    prepareHandover: (input: Parameters<typeof prepare>[2]) =>
      mutate("directory", ["work"], (tx, opId) =>
        prepare(tx, opId, input, askedAt, clock()),
      ),

    abortHandover: ({ actor }: { readonly actor: string }) =>
      mutate("directory", [], (tx, opId) => {
        const handover = readHandover(tx);
        if (!handover) return refused("no handover is prepared");
        const nowMs = clock();
        settleHandover(tx, handover, "aborted", nowMs);
        recordAudit(tx, opId, nowMs, {
          action: "abort-handover",
          actor,
          result: "aborted",
          evidence: { toStep: handover.toStep },
        });
        return changed;
      }),

    /** Record which package this start runs. It writes nothing on a Hub that
     * never took part in a rollout, or that starts again unchanged. */
    settleHubStart: (hubDigest: string) =>
      mutate("directory", [], (tx, opId) =>
        settle(tx, opId, hubDigest, clock()),
      ),
  };
}
