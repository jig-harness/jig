/** Read durable budgets, detect stalls and arm reflection without spending an undispatched attempt. */
import type { DriveRoundContext } from "./round-context.ts";

import {
  roundFingerprint,
  advanceStallStreak,
  STALLED_EXIT,
  MAX_ROUNDS_EXIT,
  reflectDutyArmed,
} from "./settings.ts";

import { loopEconomy, leftoverReport, severityWarnings } from "./reports.ts";

import { describeLeftovers, passLeftovers } from "./restart.ts";

import type { run } from "../../../../../../../plugin/shared/drive/proc.ts";

import {
  fail,
  isDigits,
} from "../../../../../../../plugin/shared/drive/cli.ts";

import { runDriveState } from "../state/client.ts";

import { reflectDepthPastLast } from "../state/schema.ts";

import { prepareQuotaSpawn } from "../quota/index.ts";

import { passEnv } from "./repair.ts";

import {
  linesSince,
  narrativeLines,
  recordedDecisions,
  stallNotice,
} from "./restart.ts";

import { recordDriveEvent } from "./rearm.ts";

import { circuitStop } from "./circuit-breaker.ts";

import { driverRuntime } from "./runtime.ts";
import {
  type StallReasons,
  stallReasonsLine,
  stallReasonsOf,
} from "../state/events.ts";

import {
  CI_HOLD_DEADLOCK,
  CI_HOLD_DEADLOCK_REASON,
  CI_HOLD_DEADLOCK_NEXT,
  finishSince,
  readRoundFinishes,
  type RoundFinish,
  sharedFinish,
} from "../state/round-finish.ts";

import { resolveStateDir } from "../state/store.ts";

import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { ciPolicy } from "../../../../../../../plugin/shared/drive/ci-policy.ts";

import { measureStop } from "./stop-measure.ts";

import { exportPolicyBase, policyBaseNotice } from "./policy-base.ts";

import {
  currentAutonomy,
  describeAutonomy,
} from "../../../../../../../plugin/shared/autonomy.ts";

/**
 * The autonomy level this round's pass decides under, and where it came
 * from, read afresh each round so a change applies to the next one. An
 * invalid setting is reported here and refused by the pass's own read.
 */
function autonomyLine(): string {
  try {
    return describeAutonomy(currentAutonomy());
  } catch (err) {
    return `autonomy: unreadable (${err instanceof Error ? err.message : String(err)})`;
  }
}

export async function checkRoundStall(
  status: Record<string, unknown>,
  context: DriveRoundContext,
  stallRounds: number,
): Promise<number | "continue" | null> {
  // The stall check runs HERE — after the gate said ROUND_READY, before this
  // gate spends anything (the pre-pass Ready record, the durable attempt
  // bump, the pass itself). The first iteration has no previous fingerprint,
  // and the only way back to this point is a completed pass, so an unchanged
  // fingerprint always indicts the pass that just ran. An unmeasurable gate
  // (null fingerprint) resets the streak rather than extending it — the
  // detector may only ever stop on positive evidence of sameness; anything
  // less falls through to the --max-rounds bound exactly as before.
  const fingerprint = roundFingerprint(status);
  context.noopRounds = advanceStallStreak(
    context.prevFingerprint,
    fingerprint,
    context.noopRounds,
  );
  context.prevFingerprint = fingerprint;
  if (context.noopRounds === 0) {
    context.stallExtraRound = false;
    context.stallFinishes = [];
  } else
    context.stallFinishes = [
      ...(context.stallFinishes ?? []),
      await lastPassFinish(context.pr),
    ];
  if (stallRounds > 0 && context.noopRounds >= stallRounds) {
    const held = sharedFinish(context.stallFinishes ?? []);
    // Passes that agree are named by their shared finish; a tally beside it
    // would repeat the same reason.
    const reasons =
      held === null
        ? (stallReasonsOf(context.stallFinishes ?? []) ?? null)
        : null;
    const diagnostics = [
      ...stallDiagnostics(status, context),
      ...passFinishLines(held, reasons),
    ];
    for (const line of diagnostics) console.error(line);
    // One more round before the stop, with these diagnostics in the pass's
    // notice: a pass that stood down for a reason it can see past once told
    // is the measured case, and a second identical gate after it stops.
    if (!context.stallExtraRound) {
      context.stallExtraRound = true;
      context.stallNarrative = await narrativeLines(context.pr);
      context.passNotice = stallNotice(
        diagnostics,
        describeLeftovers(await passLeftovers({ fingerprint: false })),
      );
      await recordDriveEvent(context.pr, "restart", "stall");
      console.error(
        "  Running ONE more round with these diagnostics in the pass notice before stopping.",
      );
      return null;
    }
    console.error(
      `  The extra round changed nothing either. Stopping rather than spending the rest of --max-rounds (${context.maxRoundsN})`,
    );
    console.error(
      `  on no-ops; fix why the passes did not act, then re-arm. ($DRIVE_PR_STALL_ROUNDS=${stallRounds}; 0 disables this stop.)`,
    );
    for (const line of await stallDecisions(context)) console.error(line);
    // WHY it stopped is above; WHAT it left behind is here. A pass can make
    // substantive, correct edits and still trip this stop by standing down
    // before committing them — the stall predicate keys on what the loop can
    // observe (head, threads, findings), and an uncommitted edit moves none
    // of those. `loopEconomy()` runs before `leftoverReport()` although it
    // prints after it, so the worktree is certified last, right before the
    // exit, and an edit landing during the network work is not missed.
    const economyReport = await loopEconomy(context.pr);
    process.stderr.write(await leftoverReport());
    process.stderr.write(economyReport);
    await recordStallOutcome(status, held, context.pr);
    driverRuntime.stallReasons = reasons;
    return STALLED_EXIT;
  }

  return null;
}

/**
 * Capture the stall's remaining work against the head the gate observed.
 * The deadlock name needs positive evidence on both sides: local commits the
 * pull request head lacks, a required check the gate's fresh CI read names as
 * failing on that head, and every required check settled (completed — none
 * still queued, running, cancelled, or not yet observed). Optional failures
 * and waits while another required check is still queued or running stay an
 * ordinary `CI_HOLD_WAIT`, whose wait clears on its own — naming those a
 * deadlock parks for a person what a re-drive finishes once the checks
 * complete. A pull request head the clone cannot read measures the stop's
 * left work the normal way, against the driven branch's remote ref, so an
 * unreadable probe never records "no work" over commits the remote lacks.
 */
export async function recordStallOutcome(
  status: Record<string, unknown>,
  held: { state: string; reason: string } | null,
  pr?: string,
): Promise<void> {
  const apiHead = (status.head as Record<string, unknown> | undefined)?.api;
  const holdWaitHead =
    held?.state === "CI_HOLD_WAIT" &&
    typeof apiHead === "string" &&
    /^[0-9a-f]{40}$/.test(apiHead)
      ? apiHead
      : undefined;
  const leftovers = await passLeftovers({
    fingerprint: false,
    ...(holdWaitHead === undefined ? {} : { base: holdWaitHead }),
  });
  const probed =
    holdWaitHead === undefined ||
    (leftovers.unpushed !== null && leftovers.onRemote !== null);
  if (!probed)
    console.error(
      "  CI hold stall: could not read local commits against the pull request head.",
    );
  const holdDeadlock =
    holdWaitHead !== undefined &&
    probed &&
    leftovers.onRemote === true &&
    (leftovers.unpushed ?? 0) > 0 &&
    (await requiredCheckDeadlock(status, pr));
  driverRuntime.stopLeftWork = await measureStop(
    probed ? leftovers : undefined,
  );
  driverRuntime.stallFinish = holdDeadlock
    ? { state: CI_HOLD_DEADLOCK, reason: CI_HOLD_DEADLOCK_REASON }
    : held;
  if (holdDeadlock)
    console.error(`  ${CI_HOLD_DEADLOCK_REASON}. ${CI_HOLD_DEADLOCK_NEXT}`);
}

function stringListOrNull(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((entry) => typeof entry === "string")
    ? (value as string[])
    : null;
}

function lowerSet(items: readonly string[]): Set<string> {
  return new Set(items.map((s) => s.toLowerCase()));
}

function deadlockCheckSets(status: Record<string, unknown>) {
  const failingRuns = stringListOrNull(status.failingCheckRunNames);
  const failingStatuses = stringListOrNull(status.failingStatusNames);
  const pendingRuns = stringListOrNull(status.pendingCheckRunNames);
  const pendingStatuses = stringListOrNull(status.pendingStatusNames);
  const unsettledRuns = stringListOrNull(status.unsettledCheckRunNames);
  const unsettledStatuses = stringListOrNull(status.unsettledStatusNames);
  const completedRuns = stringListOrNull(status.completedCheckRunNames);
  const completedStatuses = stringListOrNull(status.completedStatusNames);
  if (
    failingRuns === null ||
    failingStatuses === null ||
    pendingRuns === null ||
    pendingStatuses === null ||
    unsettledRuns === null ||
    unsettledStatuses === null ||
    completedRuns === null ||
    completedStatuses === null
  )
    return null;
  return {
    failingRunSet: new Set(failingRuns),
    failingStatusSet: lowerSet(failingStatuses),
    unsettledRunSet: new Set([...pendingRuns, ...unsettledRuns]),
    unsettledStatusSet: lowerSet([...pendingStatuses, ...unsettledStatuses]),
    completedRunSet: new Set(completedRuns),
    completedStatusSet: lowerSet(completedStatuses),
  };
}

/**
 * Whether the gate's fresh CI read proves a required check failed on the head
 * and every required check has completed (none is pending, cancelled, skip-only,
 * aborted, or unobserved on either check runs or commit statuses). Fails closed
 * to `false` when required checks or any CI listing is unreadable or incomplete.
 */
async function requiredCheckDeadlock(
  status: Record<string, unknown>,
  pr?: string,
): Promise<boolean> {
  let requiredChecks: readonly string[];
  try {
    requiredChecks = (await ciPolicy(pr)).requiredChecks;
  } catch (error) {
    swallow(
      error,
      "the required checks for the CI hold deadlock are unreadable",
    );
    return false;
  }
  if (requiredChecks.length === 0) return false;
  const sets = deadlockCheckSets(status);
  if (sets === null) return false;
  const isUnsettled = (name: string): boolean =>
    sets.unsettledRunSet.has(name) ||
    sets.unsettledStatusSet.has(name.toLowerCase());
  const isFailing = (name: string): boolean =>
    !isUnsettled(name) &&
    (sets.failingRunSet.has(name) ||
      sets.failingStatusSet.has(name.toLowerCase()));
  const isCompleted = (name: string): boolean =>
    !isUnsettled(name) &&
    (sets.completedRunSet.has(name) ||
      sets.completedStatusSet.has(name.toLowerCase()));
  return requiredChecks.some(isFailing) && requiredChecks.every(isCompleted);
}

/** What the stalled passes recorded as they finished, as the stop prints it: the state they all ended on, and how each finished. */
function passFinishLines(
  held: { state: string; reason: string } | null,
  reasons: StallReasons | null,
): string[] {
  return [
    ...(held === null
      ? []
      : [
          `  Every one of those passes ended finish-round.ts ${held.state}: ${held.reason}`,
        ]),
    ...(reasons === null
      ? []
      : [`  How those passes finished: ${stallReasonsLine(reasons)}`]),
  ];
}

/**
 * How the last pass's round finished (`state/round-finish.ts`): the newest
 * finish recorded since that pass started; `null` when it recorded none or
 * the state directory cannot be resolved.
 */
async function lastPassFinish(pr: string): Promise<RoundFinish | null> {
  const started = driverRuntime.passStartedAt;
  if (started === null) return null;
  try {
    return finishSince(readRoundFinishes(await resolveStateDir(), pr), started);
  } catch (error) {
    swallow(error, "the stalled pass's round finish is unreadable");
    return null;
  }
}

/**
 * What the passes recorded deciding, as the stall stop prints it: what the
 * extra round's pass wrote, which names what stops the round now; when it
 * wrote nothing, the narrative's last lines, said to predate that round,
 * since what they describe may no longer hold.
 */
async function stallDecisions(context: DriveRoundContext): Promise<string[]> {
  const now = await narrativeLines(context.pr);
  const fresh = linesSince(context.stallNarrative ?? [], now).slice(-12);
  if (fresh.length > 0)
    return [
      "  What the passes decided (what the extra round's pass recorded, the end of the handoff narrative):",
      ...fresh.map((line) => `    ${line}`),
    ];
  const earlier = await recordedDecisions(context.pr);
  if (earlier.length === 0)
    return [
      "  What the passes decided: nothing recorded in the handoff narrative — read the pass output.",
    ];
  return [
    "  What the passes decided: the extra round's pass recorded nothing. The narrative's last lines predate it, so what they describe may no longer hold:",
    ...earlier.map((line) => `    ${line}`),
  ];
}

/** What the stalled passes left unchanged, as the stop and the notice print it. */
function stallDiagnostics(
  status: Record<string, unknown>,
  context: DriveRoundContext,
): string[] {
  const work = (status.work ?? {}) as Record<string, unknown>;
  // A count can be null per-field while the fingerprint still matched on
  // the other one; "?" reads as "unmeasured", which is what null means.
  const count = (v: unknown) => (typeof v === "number" ? String(v) : "?");
  const apiHeadShort = String(
    (status.head as Record<string, unknown> | undefined)?.api ?? "",
  ).slice(0, 12);
  return [
    `the last ${context.noopRounds} completed pass(es) on PR #${context.pr} changed NOTHING this loop can observe:`,
    `  head ${apiHeadShort} unmoved, ${count(work.unresolvedThreads)} unresolved thread(s) and`,
    `  ${count(work.summaryUnaddressed)} unaddressed summary finding(s), with ${count(work.parkedThreads)} thread(s)`,
    `  and ${count(work.parkedSummaryFindings)} summary finding(s) parked — identical before and after.`,
    "  The SAME thread ids, comment versions and finding fingerprints, not merely the same totals —",
    "  nothing was replied to, resolved, addressed, parked or replaced, and local HEAD did not",
    "  move. A pass that exits 0 without acting — e.g. one that stood down after",
    "  mistaking its own parent driver for a competing drive — looks exactly like this.",
  ];
}

async function peekRoundState(
  peekRes: Awaited<ReturnType<typeof run>>,
  apiHead: string,
  context: DriveRoundContext,
): Promise<
  | number
  | "continue"
  | {
      peekedAttempts: number;
      peekedLastReflectedRound: number | undefined;
      peekedLastReflectedAttempts: number | undefined;
    }
> {
  let peekedAttempts = 0;
  let peekedLastReflectedRound: number | undefined | undefined;
  let peekedLastReflectedAttempts: number | undefined | undefined;
  try {
    const peeked = JSON.parse(peekRes.stdout) as {
      attempts?: unknown;
      attemptsHead?: unknown;
      lastReflectedRound?: unknown;
      lastReflectedAttempts?: unknown;
    };
    const priorAttempts =
      typeof peeked.attempts === "number" &&
      Number.isInteger(peeked.attempts) &&
      peeked.attempts >= 0
        ? peeked.attempts
        : null;
    peekedAttempts =
      peeked.attemptsHead === apiHead && priorAttempts !== null
        ? priorAttempts + 1
        : 1;
    // `lastReflectedRound` is untouched by a head change — `rounds` is
    // cumulative, not per-head, so no reset applies here.
    peekedLastReflectedRound =
      typeof peeked.lastReflectedRound === "number"
        ? peeked.lastReflectedRound
        : undefined;
    // `lastReflectedAttempts`, unlike `lastReflectedRound`, IS reset by a
    // head change — `bump-attempt`'s own head-change branch zeroes it in
    // the SAME atomic update that resets `attempts` to 1. Reading the
    // stored value unconditionally here left a stale baseline from the
    // PREVIOUS head in place after a head change — e.g. `peekedAttempts`
    // correctly reset to 1 while this stayed at 8 from the old head, so
    // `reflectDepthPastLast`'s `attempts - lastReflectedAttempts` computed
    // `1 - 8` instead of `1 - 0`, delaying the /reflect duty by however
    // many passes the old head had already reflected past.
    peekedLastReflectedAttempts =
      peeked.attemptsHead === apiHead &&
      typeof peeked.lastReflectedAttempts === "number"
        ? peeked.lastReflectedAttempts
        : undefined;
  } catch {
    // Fail closed: this `get` call already succeeded (checked above), so a
    // JSON parse failure here means drive-state.ts returned malformed
    // output for a request that otherwise worked — not an absence of
    // evidence to fail open on, the way an unreadable READ is treated
    // elsewhere. Leaving `peekedAttempts` at 0 let a
    // malformed-but-successful response under-count the round/max-rounds
    // check and dispatch another pass past the budget instead of enforcing
    // it.
    fail(1, `cannot parse durable state for PR #${context.pr}; stopping`);
  }

  return {
    peekedAttempts,
    peekedLastReflectedRound,
    peekedLastReflectedAttempts,
  };
}

export async function readRoundBudget(
  status: Record<string, unknown>,
  context: DriveRoundContext,
  reasonLine: string,
): Promise<
  | number
  | "continue"
  | {
      counted: number;
      peekedAttempts: number;
      peekedLastReflectedRound: number | undefined;
      peekedLastReflectedAttempts: number | undefined;
      round: number;
      apiHead: string;
    }
> {
  const apiHead = String(
    (status.head as Record<string, unknown> | undefined)?.api ?? "",
  );
  const countedRes = await runDriveState(["rounds", context.pr], {
    stderr: "inherit",
  });
  if (countedRes.code !== 0) {
    fail(
      1,
      `cannot read the durable round count for PR #${context.pr}; stopping`,
    );
  }
  // A NON-MUTATING peek at what this round's attempt count WOULD become.
  // The durable `bump-attempt` commit itself now happens only immediately
  // before the pass is actually dispatched, several awaits below — nothing
  // here may charge the budget yet, because everything between here and
  // dispatch can still abort without a pass ever running. An earlier
  // revision charged here and refunded on abort; that compensating refund
  // had its own correctness gaps (an ABA case on its compare-and-swap)
  // that a "never charge until certain" design does not need to defend
  // against at all. `get`, not `attempts` alone, because the peek must
  // know whether THIS head still matches the stored `attemptsHead` — a
  // head change resets the count to 1, exactly like `bump-attempt`'s own
  // reset branch. Also carries
  // `lastReflectedRound`/`lastReflectedAttempts` for the reflect-duty
  // check below, in the SAME read: a separate, later `get` call would
  // still be reading state from BEFORE this round's commit, understating
  // `reflectDepthPastLast` by exactly one round every time (caught in
  // testing after the restructuring away from charge-then-refund).
  const peekRes = await runDriveState(["get", context.pr], {
    stderr: "inherit",
  });
  if (peekRes.code !== 0) {
    fail(1, `cannot read durable state for PR #${context.pr}; stopping`);
  }
  const peekRoundStateResult = await peekRoundState(peekRes, apiHead, context);
  if (peekRoundStateResult === "continue") return "continue";
  if (typeof peekRoundStateResult !== "object") return peekRoundStateResult;
  const {
    peekedAttempts,
    peekedLastReflectedRound,
    peekedLastReflectedAttempts,
  } = peekRoundStateResult;
  const countedRaw = countedRes.stdout.trim();
  const counted = isDigits(countedRaw) ? Number.parseInt(countedRaw, 10) : 0;
  const round = Math.max(counted, peekedAttempts);
  // The round ceiling and the wall-clock cap stop before the budget's own
  // bound: a pull request past either is a person's to drive on.
  const circuit = await circuitStop(context.circuit, counted, context.dryRun);
  if (circuit !== null) return circuit;
  if (counted > context.maxRoundsN || peekedAttempts > context.maxAttemptsN) {
    console.error(
      `hit --max-rounds (${context.maxRoundsN}) on PR #${context.pr} without converging`,
    );
    console.error("This is a NON-CONVERGENCE report, not a quiet stop:");
    console.error(reasonLine);
    // The exhausted-budget exit is exactly where the economy matters most:
    // whatever the loop spent, it spent without finishing.
    process.stderr.write(await loopEconomy(context.pr));
    return MAX_ROUNDS_EXIT;
  }

  context.budgetAtLimit =
    counted >= context.maxRoundsN && peekedAttempts >= context.maxAttemptsN;
  console.error(
    `--- round ${round}/${context.maxRoundsN} on PR #${context.pr} ---`,
  );
  const policyBase = await exportPolicyBase(context.pr);
  console.error(autonomyLine());
  const policyNotice = policyBaseNotice(policyBase);
  if (policyNotice !== null) console.error(policyNotice);
  console.error(reasonLine);
  process.stderr.write(await severityWarnings(context.pr));

  return {
    counted,
    peekedAttempts,
    peekedLastReflectedRound,
    peekedLastReflectedAttempts,
    round,
    apiHead,
  };
}

export async function prepareRoundPass(
  counted: number,
  peekedAttempts: number,
  peekedLastReflectedRound: number | undefined,
  peekedLastReflectedAttempts: number | undefined,
  round: number,
  context: DriveRoundContext,
): Promise<number | "continue" | null> {
  // Past the third round, a `/reflect` pass is due: rounds that keep
  // producing findings are evidence of a scaffolding or
  // reviewer-configuration gap, and the round that discovers it is worth
  // more than the round that patches one more instance. Waiting for
  // --max-rounds is too late — that is the bound, not the signal.
  //
  // A control loop cannot invoke a slash command, so this arms the PASS,
  // which can: the flag is exported into its environment (SKILL.md § 3
  // makes acting on it part of the round) and announced on stderr for the
  // human watching. It is a duty, not a gate — blocking here would strand
  // an unattended drive on a step only an agent can perform.
  const reflectAfterRaw = process.env.DRIVE_PR_REFLECT_AFTER ?? "3";
  const reflectAfter = isDigits(reflectAfterRaw)
    ? Number.parseInt(reflectAfterRaw, 10)
    : 3;
  // Measured forward from where a /reflect was LAST RECORDED
  // (drive-state.ts set-reflected), not from zero: a duty keyed on the
  // absolute round re-arms every round forever against a reflect that
  // already happened. `reflectDepthPastLast` is the shared predicate —
  // drive-status.ts derives the `reflectDue` report field from the same
  // function over the same durable state, which is what makes the duty fire
  // on interactive runs too and what stops the two answering differently
  // (this env var is the legacy transport for passes driven from here).
  //
  // Built from the EARLY peek above, not a fresh `get` here: a separate
  // read at this point would still be reading state from BEFORE this
  // round's own `bump-attempt` commit, which now happens only right before
  // dispatch — understating depth by exactly one round, every round, and
  // silently delaying the duty past its own threshold. `rounds` comes from
  // `countedRes` above for the same reason: it is already this round's
  // accurate value, read once.
  const depth = reflectDepthPastLast({
    rounds: counted,
    attempts: peekedAttempts,
    ...(peekedLastReflectedRound === undefined
      ? {}
      : { lastReflectedRound: peekedLastReflectedRound }),
    ...(peekedLastReflectedAttempts === undefined
      ? {}
      : { lastReflectedAttempts: peekedLastReflectedAttempts }),
  });
  if (reflectDutyArmed(depth, reflectAfter)) {
    process.env.DRIVE_PR_REFLECT_DUE = String(round);
    console.error(
      `  ⚠ round ${round} is ${Number.isFinite(depth) ? depth : "an unreadable distance"} past the last recorded reflection (threshold ${reflectAfter}): /jig:reflect is DUE before triaging this round.`,
    );
    console.error(
      "    Repeat findings at this depth are a scaffolding gap, not reviewer noise.",
    );
  } else {
    delete process.env.DRIVE_PR_REFLECT_DUE;
  }

  if (context.dryRun) {
    {
      const stage = await previewRoundPass(context);
      if (stage !== null) return stage;
    }
  }

  return null;
}

async function previewRoundPass(
  context: DriveRoundContext,
): Promise<number | "continue" | null> {
  // Reports the AMENDED command, because that is the one a real round
  // would spawn. Printing the argv as typed would hide the one
  // modification this driver makes to it — so an operator whose CLI
  // rejects the injected flag would see, in the surface built for
  // exactly that question, a command that works.
  const dryPrepared = prepareQuotaSpawn(context.agent, passEnv());
  const dryArgv = dryPrepared?.argv ?? context.agent;
  console.error(
    `(dry-run) would run: ${dryArgv.length > 0 ? dryArgv.join(" ") : "<no pass command given>"}`,
  );
  if (dryPrepared !== null) {
    // Mirrors the real-run branch below: `--resume <id>`, `--continue`
    // and a bare `--resume` are all correlated WITHOUT amending argv
    // (`dryArgv` above already shows that faithfully), so a message
    // claiming `--session-id` was added would be false for every one of
    // them. Distinguish by the same length check the real-run branch
    // uses, not by whether a correlation exists at all.
    const amended = dryPrepared.argv.length !== context.agent.length;
    console.error(
      amended
        ? `  (--session-id ${dryPrepared.correlation.sessionId} is added by this driver to bind quota evidence to the pass; DRIVE_PR_QUOTA_NO_SPAWN_PREP=1 disables it.)`
        : `  (correlated for quota attribution without amending argv: ${dryPrepared.correlation.vendor} session ${dryPrepared.correlation.sessionId ?? "(no exact id — a deliberately resumed/continued session)"}; DRIVE_PR_QUOTA_NO_SPAWN_PREP=1 disables it.)`,
    );
  }
  return 0;
}
