// Scope: the decisions that close an effect from what its host reports: it was
// made, it was refused, its worker can no longer have started, or it was never
// asked for. Each one frees the targets it held, so the same attempt can go on
// to its next effect. An attestation that the host never handed the effect
// over is in settlement.ts.
import type {
  EffectKind,
  EffectReconcileRequest,
  EffectTarget,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { recordAttemptContact } from "./attempt-contact.ts";
import {
  changed,
  HubStorageError,
  identifier,
  type Queries,
  unchanged,
} from "./connection.ts";
import {
  enrollmentEnded,
  opensPullRequest,
  pushedHead,
  storedEffect,
} from "./effects.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson, decidedNow, parseStoredJson } from "./records.ts";
import {
  checkedGenerationAndGrant,
  checkReplay,
  conflict,
  grantStale,
  replayIdentity,
  saveReplay,
} from "./replay.ts";
import {
  bindingPayload,
  type EffectSettlement,
  matchingEffect,
  releaseSettledEffect,
} from "./settlement.ts";
import { reconcileLaunchRuns } from "./measurement/cycle-upkeep.ts";

type Reconciliation = EffectReconcileRequest["payload"];
type Applied = Extract<Reconciliation, { resolution: "confirmed-applied" }>;
type Refused = Extract<Reconciliation, { resolution: "definite-refusal" }>;
type Absent = Extract<Reconciliation, { resolution: "confirmed-absent" }>;
export type AppliedProof = Applied["appliedProof"];

/** What the host reports, as the wire carries it. */
export type ReportedOutcome =
  | Pick<Applied, "resolution" | "appliedProof">
  | Pick<Refused, "resolution" | "refusalProof">
  | Pick<Absent, "resolution" | "absenceEvidence">;

const STATES = [
  "running",
  "settled",
  "confirmed-applied",
  "definite-refusal",
  "confirmed-absent",
] as const;
type ReconciledState = (typeof STATES)[number];

type Effect = NonNullable<ReturnType<typeof storedEffect>>;

/** Only a refusal from the effect's own destination settles it. */
const REFUSED_BY: Readonly<Record<EffectKind, readonly string[]>> = {
  launch: ["launch-spawn-failed"],
  "git.push": ["git-lease-rejected", "forge-http-rejected"],
  "forge.write": ["forge-http-rejected"],
  "tracker.write": ["tracker-http-rejected"],
  "pr.merge": ["forge-http-rejected"],
};

/** Whether a forge record is the pull request that was reserved: the same
 * repository and branches, at the commit that this work pushed. GitHub does
 * not tell the case of a repository's name apart. */
function provesForgeWrite(
  tx: Queries,
  effect: Effect,
  target: EffectTarget,
  proof: AppliedProof,
): boolean {
  if (proof.kind !== "forge-write-applied") return false;
  if (!opensPullRequest(target)) return true;
  const { pullRequest } = proof;
  return (
    pullRequest?.repo.toLowerCase() === target.repo.toLowerCase() &&
    pullRequest.headBranch === target.headBranch &&
    pullRequest.baseBranch === target.baseBranch &&
    pullRequest.headCommitSha ===
      pushedHead(tx, effect.work_id, target, Number(effect.attempt_no))
  );
}

/** The proof of a write names what the reservation asked for. */
export function provesWrite(
  tx: Queries,
  effect: Effect,
  proof: AppliedProof,
): boolean {
  const target = parseStoredJson(effect.target_body) as EffectTarget;
  switch (effect.effect_kind) {
    case "git.push":
      return (
        proof.kind === "git-push-applied" &&
        "expectedNewHeadSha" in target &&
        proof.observedCommitSha === target.expectedNewHeadSha
      );
    case "forge.write":
      return provesForgeWrite(tx, effect, target, proof);
    case "tracker.write":
      return proof.kind === "tracker-write-applied";
    case "pr.merge":
      return (
        proof.kind === "pr-merge-applied" &&
        "expectedHeadSha" in target &&
        proof.mergedHeadSha === target.expectedHeadSha
      );
    case "launch":
      return false;
  }
}

function startedRun(effect: Effect): unknown {
  const evidence = parseStoredJson(effect.evidence);
  return typeof evidence === "object" && evidence && "workerRunId" in evidence
    ? evidence.workerRunId
    : undefined;
}

function appliedState(
  tx: Queries,
  effect: Effect,
  proof: AppliedProof,
): ReconciledState | undefined {
  if (proof.kind === "launch-started")
    return effect.status === "possibly-started" ? "running" : undefined;
  // This Hub admits no paged review, so no launch has a page to report.
  if (proof.kind === "launch-exited")
    return effect.status === "running" &&
      proof.workerRunId === startedRun(effect) &&
      proof.reviewPageResult === undefined
      ? "settled"
      : undefined;
  return (effect.status === "possibly-sent" || effect.status === "escalated") &&
    provesWrite(tx, effect, proof)
    ? "confirmed-applied"
    : undefined;
}

/** Whether a later incarnation of the host proves that the worker is gone. The
 * Hub cannot see the host's processes, so it checks who says so: `reporter`,
 * which did not launch it. The handle's name ties the fence to this launch. */
function provesGone(
  effect: Effect,
  reporter: string,
  fence: Extract<
    ReportedOutcome,
    { absenceEvidence: object }
  >["absenceEvidence"],
): boolean {
  return (
    fence.kind === "runtime-fence" &&
    fence.previousIncarnation === effect.boot &&
    fence.currentIncarnation === reporter &&
    reporter !== effect.boot &&
    !!effect.invocation &&
    fence.runtimeHandleId.includes(effect.invocation)
  );
}

/** The state a report proves, or undefined when it proves nothing. */
function provenState(
  tx: Queries,
  effect: Effect,
  reporter: string,
  reported: ReportedOutcome,
): ReconciledState | undefined {
  switch (reported.resolution) {
    case "confirmed-applied":
      return appliedState(tx, effect, reported.appliedProof);
    case "definite-refusal":
      return (effect.status === "possibly-started" ||
        effect.status === "possibly-sent") &&
        REFUSED_BY[effect.effect_kind].includes(reported.refusalProof.kind)
        ? "definite-refusal"
        : undefined;
    case "confirmed-absent":
      // The other destinations need a fence this Hub verified, and it has none.
      return (effect.status === "possibly-started" ||
        (effect.status === "escalated" && effect.effect_kind === "launch")) &&
        provesGone(effect, reporter, reported.absenceEvidence)
        ? "confirmed-absent"
        : undefined;
  }
}

function replayedState(outcome: unknown): ReconciledState {
  const state =
    typeof outcome === "object" && outcome && "state" in outcome
      ? STATES.find((known) => known === outcome.state)
      : undefined;
  if (!state)
    throw new HubStorageError(
      "invalid-database",
      "invalid effect settlement replay receipt",
    );
  return state;
}

export function effectOutcomeOperations(
  mutate: RecoveryMutation,
  now: () => number,
) {
  return {
    /** Settle an effect from its host's typed proof. A lost answer is asked
     * for again under the same key, and gets the same state. */
    settleEffect(input: EffectSettlement, reported: ReportedOutcome) {
      const identity = replayIdentity(
        input.hostId,
        "OP-EFF-04",
        input,
        { ...bindingPayload(input), ...reported },
        input.nowMs,
      );
      return mutate(
        "work",
        ["directory"],
        (tx, opId) => {
          const decided = decidedNow(input, now);
          if (!checkedGenerationAndGrant(tx, decided)) return grantStale;
          const effect = matchingEffect(tx, input);
          if (!effect) return conflict("not-found");
          const replay = checkReplay(tx, identity, "work");
          if (replay.kind === "conflict") return conflict("key-reused");
          if (replay.kind === "prior")
            return { ...unchanged, state: replayedState(replay.outcome) };
          // An escalated effect takes the proof that it was made, or that its
          // worker is gone. Anything weaker leaves it to the owner, and so does
          // the end of the enrollment that made it.
          const state =
            effect.status === "escalated" && enrollmentEnded(tx, effect)
              ? undefined
              : provenState(tx, effect, input.boot, reported);
          if (!state) return conflict("reconciliation-proof-invalid");
          const { resolution: _, ...evidence } = reported;
          if (state === "running")
            tx.run(
              sql`UPDATE effect SET status='running',evidence=${canonicalJson(
                "appliedProof" in evidence ? evidence.appliedProof : {},
              )} WHERE p='work' AND reservation=${input.reservationId}`,
            );
          else releaseSettledEffect(tx, input, state, evidence);
          if (effect.effect_kind === "launch")
            reconcileLaunchRuns(tx, input.workId, input.attempt, input.nowMs);
          recordAttemptContact(tx, input.workId, input.attempt, decided.nowMs);
          saveReplay(tx, identity, "work", opId, { state });
          return { ...changed, state };
        },
        { retryKey: identity.key },
      );
    },

    /** Close a reservation nobody consumed, and with it any consume still on
     * its way. A reservation already abandoned needs no second decision. */
    abandonEffect(input: Omit<EffectSettlement, "invocationId">) {
      identifier(input.reservationId);
      return mutate("work", ["directory"], (tx) => {
        if (!checkedGenerationAndGrant(tx, decidedNow(input, now)))
          return grantStale;
        const effect = storedEffect(tx, input.reservationId);
        if (
          effect?.host_id !== input.hostId ||
          effect.work_id !== input.workId ||
          Number(effect.attempt_no) !== input.attempt
        )
          return conflict("not-found");
        if (effect.status === "abandoned") return unchanged;
        if (effect.status !== "reserved") return conflict("already-consumed");
        releaseSettledEffect(tx, input, "abandoned");
        return changed;
      });
    },
  };
}
