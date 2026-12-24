/** Dispatch one charged CI-repair pass on a converged head and read its end. */
import {
  ok,
  type Outcome,
} from "../../../../../../../plugin/shared/outcome.ts";
import { redactReportText } from "../../../../shared/closing-report.ts";
import { readPrSnapshot } from "../ci-hold-state.ts";
import { recordCiAttempt } from "./ci-attempt-record.ts";
import {
  type CiAttempts,
  chargeRepair,
  repairSelection,
} from "./ci-attempts.ts";
import { failedRunsToTell, failedStatusesToTell } from "./failed-runs.ts";
import type { FailingChecks } from "./infra-recovery.ts";
import {
  ciRepairPolicyOverlay,
  ciRepairSkillSetting,
} from "../ci-repair-overlay.ts";
import { ciRepairPassModel } from "../pass-model.ts";
import { claudeModelIds } from "../../../../../../../plugin/shared/agent-harness/claude-code.ts";
import { repairRound } from "./pass-round.ts";
import { type RepairCi, runRepairPass } from "./repair.ts";
import type { RepairDispatch } from "./settings.ts";
import type { ProviderTransportReset } from "../../../../shared/outbound/provider-transport.ts";
import { restartAfterTransportReset } from "./transport-restart.ts";
import type { DriveRoundContext } from "./round-context.ts";
import { driverRuntime } from "./runtime.ts";
import { rearmPass } from "./rearm.ts";
import { handleRepairProviderWall } from "./review-quota.ts";
import { stopFinalCi } from "./failure-stop.ts";
import { namedThreads, readStandDown } from "./stand-down-read.ts";
import { waitOutPushHold } from "./push-hold.ts";

/**
 * What a CI-repair pass is told beside its detail: the failed runs, the
 * failing commit statuses and the repository's CI-repair skill. An invalid
 * `ci.repair_skill` stops the drive.
 */
export async function repairChannel(
  pr: string,
  failing: FailingChecks,
): Promise<Outcome<RepairCi>> {
  const skill = ciRepairSkillSetting(ciRepairPolicyOverlay);
  if (!skill.ok) return skill;
  if (skill.value !== undefined)
    console.error(`  The pass loads the CI-repair skill ${skill.value}.`);
  return ok({
    failedRuns: await failedRunsToTell(pr, failing.runs),
    failedStatuses: failedStatusesToTell(failing.statuses),
    ...(skill.value === undefined ? {} : { repairSkill: skill.value }),
  });
}

/**
 * A lock takeover ended the repair pass. Re-join the SAME witness the
 * ordinary-pass path joins on its own `compromised` branch: the takeover
 * stopped this repair pass from a TIMER callback, which could not wait, so
 * `passStopWitness` is the only place that wait is still live. Clearing
 * `held` on an unwitnessed termination is what keeps the loop-top
 * `compromised` check from releasing a lock over a repair descendant that
 * may still be running.
 */
export async function afterTakeover(
  context: DriveRoundContext,
): Promise<"continue"> {
  if (
    driverRuntime.passStopWitness !== null &&
    !(await driverRuntime.passStopWitness)
  )
    context.held.length = 0;
  return "continue";
}

export function repairCommand(context: DriveRoundContext): string[] | number {
  try {
    return ciRepairPassModel(
      context.agent,
      ciRepairPolicyOverlay,
      context.routingStage,
      undefined,
      context.passCommandNamesModel,
      claudeModelIds(
        context.agent[0],
        process.env,
        process.cwd(),
        context.agent,
      ),
      context.passModelOverride,
    );
  } catch (error) {
    return stopFinalCi(
      "CI repair pass model",
      error instanceof Error ? error.message : String(error),
      "read",
    );
  }
}

/**
 * Whether the pass left the head as it found it and the driver's own read
 * now finds open review work there: the pass stood down because its gate
 * read `ROUND_READY`, as the task-matching rule tells it to. Such a pass
 * repaired nothing, so it spends no CI-repair charge, and the driver's next
 * gate dispatches the review round. Checked only when nothing outranks the
 * pass's own result (a takeover, a mailbox directive, a closed pull request
 * or a provider wall) and the pass ended cleanly: exit 0, no deadline.
 */
async function stoodDownForReview(
  context: DriveRoundContext,
  head: string,
  repair: Extract<
    Awaited<ReturnType<typeof runRepairPass>>,
    { dispatched: true }
  >,
): Promise<boolean> {
  if (
    driverRuntime.compromised !== "" ||
    repair.postPassMailboxExit !== null ||
    repair.code === 5 ||
    repair.providerWall != null ||
    // A pass that failed, or was killed at its deadline (its tree possibly
    // still running, its locks cleared), did not cleanly stand down: a
    // review finding that arrived meanwhile must not waive its charge.
    repair.code !== 0 ||
    repair.timedOut
  )
    return false;
  const read = await readStandDown(context, head);
  if (!read.reviewWork) return false;
  console.error(
    `  The CI-repair pass stood down on head ${head}: the driver's read finds open review work (threads: ${namedThreads(read.threads)}). No CI-repair charge; the next round is a review round.`,
  );
  return true;
}

type DispatchedRepair = Extract<RepairDispatch, { dispatched: true }>;

/**
 * The confirmed transient provider transport reset that `repair` failed
 * solely on, or `null` when it succeeded, stopped on a provider wall, or
 * has a takeover, mailbox directive or merged pull request ahead of it.
 */
function transportResetRestart(
  repair: DispatchedRepair,
): ProviderTransportReset | null {
  if (
    repair.code === 0 ||
    repair.code === 5 ||
    repair.providerWall != null ||
    repair.postPassMailboxExit !== null ||
    driverRuntime.compromised !== ""
  )
    return null;
  return repair.providerTransportReset ?? null;
}

/** Restart a CI-repair pass after a confirmed transient provider transport reset. */
async function restartChargedTransportReset(
  reset: ProviderTransportReset,
  context: DriveRoundContext,
): Promise<number | "continue"> {
  const decision = await restartAfterTransportReset(
    reset,
    await repairRound(context.pr),
    context,
    "CI-repair pass",
  );
  return decision.kind === "continue"
    ? "continue"
    : stopFinalCi("CI repair pass", decision.detail, "tool");
}

/** End the drive on a pull request that merged or closed during the pass. */
function stoppedBeingOpen(context: DriveRoundContext): number {
  console.error(
    `PR #${context.pr} stopped being open during the CI-repair pass; stopping.`,
  );
  return 5;
}

/**
 * The step after a charged pass that ended with a non-zero exit, a deadline
 * kill included. A pull request that is no longer open ends the drive as
 * such, wherever its head is. The pass may have pushed its fix before it
 * ended: a head that moved away from `head` goes back to the top of the loop,
 * as after an exit 0. An unmoved head stops for a person, and so does one that
 * could not be read, which is never taken as moved. A pass whose termination
 * could not be witnessed stops whatever the head says: its locks are dropped
 * and a descendant may still be writing to the tree. `readHead` reads the pull
 * request.
 */
export async function settleFailedRepair(
  context: DriveRoundContext,
  head: string,
  repair: Pick<DispatchedRepair, "code" | "unwitnessed">,
  readHead: typeof readPrSnapshot = readPrSnapshot,
): Promise<number | "continue"> {
  const stop = (why: string): number =>
    stopFinalCi(
      "CI repair pass",
      `the CI-repair pass failed with exit ${repair.code}${why}; stopping for /fix-ci by hand.`,
      "tool",
    );
  if (repair.unwitnessed === true) return stop("");
  const current = await readHead(context.pr, null);
  // The read is an await a takeover can land during.
  if (driverRuntime.compromised !== "") return await afterTakeover(context);
  if (!current.ok)
    return stop(
      ` and the pull request's head could not be read (${redactReportText(current.failure.reason)})`,
    );
  if (current.value.state !== "OPEN") return stoppedBeingOpen(context);
  if (current.value.head === head) return stop("");
  console.error(
    `  The CI-repair pass ended with exit ${repair.code}, but the pull request moved from ${head} to ${current.value.head}; gating the new head.`,
  );
  return "continue";
}

/**
 * What outranks a dispatched CI-repair pass's own result, or `null`. A lock
 * takeover outranks any exit the mailbox reports, and a directive seen right
 * after the pass outranks the pass's result. `guarded-push.ts` exits 5 inside
 * the pass when the pull request merged or closed: that is reported, not a CI
 * stop nobody can push a fix to. A provider wall comes next.
 */
async function outrankingRepairOutcome(
  context: DriveRoundContext,
  repair: DispatchedRepair,
): Promise<number | "continue" | null> {
  if (driverRuntime.compromised !== "") return await afterTakeover(context);
  if (repair.postPassMailboxExit !== null) return repair.postPassMailboxExit;
  if (repair.code === 5) return stoppedBeingOpen(context);
  if (repair.providerWall != null)
    return await handleRepairProviderWall(
      repair.providerWall,
      context,
      repair.providerIdentity,
    );
  return null;
}

/**
 * A push refused by a mailbox `hold-push` directive is an interruption too,
 * not a failed repair: spend no charge, wait out the hold within its bound,
 * and let the loop re-run the CI repair on the same head — unless an outcome
 * that outranks the pass's own result answers first.
 */
async function retryHeldRepair(
  context: DriveRoundContext,
  repair: DispatchedRepair,
): Promise<number | "continue"> {
  const outranked = await outrankingRepairOutcome(context, repair);
  if (outranked !== null) return outranked;
  return await waitOutPushHold(
    context,
    driverRuntime.passRound ?? 0,
    "CI-repair pass's push",
  );
}

/**
 * Run the repair pass for `failing` and charge it once it dispatched: a
 * charge is committed only after `runRepairPass` confirms the dispatch, so no
 * abort path needs a refund. A pass that stood down for open review work is
 * not charged.
 */
export async function runChargedRepair(
  context: DriveRoundContext,
  head: string,
  failing: FailingChecks,
  attempts: CiAttempts,
  failingNames: string,
  told: RepairCi,
): Promise<number | "continue"> {
  const agent = repairCommand(context);
  if (typeof agent === "number") return agent;
  const repair = await runRepairPass(
    agent,
    context.held,
    "ci-repair",
    failingNames,
    context.mailboxCheckpoint,
    told,
    undefined,
    undefined,
    rearmPass(context),
  );
  // The pass's own pre-spawn checkpoint resumed a pause (re-gate from the
  // top) or ended the drive (stop, pause timeout, unreadable, a takeover):
  // nothing was dispatched, so nothing was charged.
  if (!repair.dispatched) return repair.resumed ? "continue" : repair.code;
  // A permission stop is a recoverable interruption: the pass left its work
  // for a re-arm, so it spends no repair charge and the next drive continues
  // the same head instead of falling through to diagnosis.
  if (repair.postPassStop !== undefined) return repair.postPassStop;
  if (repair.pushHeld === true) return await retryHeldRepair(context, repair);
  if (await stoodDownForReview(context, head, repair)) return "continue";
  // A CI-repair pass that failed solely on a confirmed transient provider
  // transport reset is retried within its own durable budget, without
  // charging the CI-repair budget or parking the account. A takeover, a
  // mailbox directive, a merged pull request or a provider wall ahead of it
  // keeps the existing precedence and falls through below.
  const transportReset = transportResetRestart(repair);
  if (transportReset !== null)
    return restartChargedTransportReset(transportReset, context);
  context.ciRepairs += 1;
  const charges = chargeRepair(head, failing, attempts);
  const charged = `head ${head}: ${charges.map((charge) => `${charge}/${context.ciRepairBudget}`).join(", ")}`;
  console.error(`  Charged CI repair for ${charged}.`);
  await recordCiAttempt(context.pr, "repair", charged);
  // The charge stands whatever outranks the pass's own result, since it ran.
  const outranked = await outrankingRepairOutcome(context, repair);
  if (outranked !== null) return outranked;
  if (repair.code !== 0) {
    if (
      context.held.length > 0 &&
      repairSelection(head, failing, attempts, context.ciRepairBudget).names
        .length === 0
    )
      return "continue";
    return await settleFailedRepair(context, head, repair);
  }
  // Re-gate rather than re-check CI here: a repair that pushed moved the head,
  // which makes every piece of evidence gathered under `reviewedHead` stale,
  // and the top of the loop is the only place entitled to rebuild it. A
  // repair that pushed nothing lands back on the same verdict and spends the
  // next unit of budget, which is what the budget is for.
  return "continue";
}
