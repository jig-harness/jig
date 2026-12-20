/** Restart a pass after a confirmed transient provider transport reset, within a durable budget. */
import {
  TRANSPORT_BUDGET_SPENT,
  TRANSPORT_RETRY_SETTING,
  type ProviderTransportReset,
} from "../../../../../../../plugin/shared/outbound/provider-transport.ts";
import type { DriveRoundContext } from "./round-context.ts";
import { driverRuntime } from "./runtime.ts";
import {
  admitPassRestart,
  describeLeftovers,
  inheritedHeadOf,
  type PassLeftovers,
  passLeftovers,
} from "./restart.ts";
import { measureStop } from "./stop-measure.ts";
import { publishRunning } from "./ledger.ts";
import { afterHandoff } from "./ledger-handoff.ts";

/** The notice the pass after a transport reset reads in `$DRIVE_PR_PASS_NOTICE`. */
function transportNotice(
  round: number,
  reset: ProviderTransportReset,
  leftovers: PassLeftovers,
  passName: string,
): string {
  const inherited = inheritedHeadOf(leftovers);
  return [
    `RESTARTED AFTER A PROVIDER TRANSPORT RESET: the ${passName} on round ${round} failed after a transient upstream transport reset (${reset.evidence}).`,
    "Nothing it did was rolled back. What it left in this tree:",
    ...describeLeftovers(leftovers),
    "Start from that state: finish, validate and push what is sound, discard what is not on purpose, then triage as usual.",
    ...(inherited === ""
      ? []
      : [
          `This pass inherits the failed pass's work at local HEAD ${inherited}. Run the § 1 gate with \`--inherited-head ${inherited}\`: without it the gate reads unpushed commits as HEAD_LAG, and can read a tree with only uncommitted edits as converged. Push what is sound through finish-round like any fix of this round.`,
        ]),
  ].join("\n");
}

/** Whether the pass restarts, or the stop detail explaining why it does not. */
export type TransportRestart =
  | { kind: "continue" }
  | { kind: "stop"; detail: string };

/**
 * Admit a restart after `reset` within `context.transportRetryBudget`: the
 * next round runs with a notice naming what the pass left, without charging
 * the CI-repair budget or parking the account. Under a drive ledger the new
 * count is published before the replacement pass is admitted, so a takeover
 * after a crash cannot spend the same retry again. A spent budget, or a count
 * that could not be recorded or published, returns the stop detail naming the
 * budget and what the pass left.
 */
export async function restartAfterTransportReset(
  reset: ProviderTransportReset,
  round: number,
  context: DriveRoundContext,
  passName: string,
): Promise<TransportRestart> {
  const leftovers = await passLeftovers();
  console.error(`  ${reset.evidence} on round ${round}.`);
  console.error(
    "  The pass tree is gone; what it was doing is NOT rolled back.",
  );
  for (const line of describeLeftovers(leftovers)) console.error(`  ${line}`);
  const restart = await admitPassRestart(
    context.pr,
    context.transportRetryBudget,
    "pass-transport",
  );
  if (restart === null) {
    console.error(
      "  Could not record this restart in the drive state, so the transport retry budget cannot be enforced: stopping.",
    );
    return {
      kind: "stop",
      detail: `could not record the transient provider transport reset restart in the drive state; ${TRANSPORT_RETRY_SETTING} cannot be enforced`,
    };
  }
  if (restart.admitted) {
    if (afterHandoff(await publishRunning(context.pr)) !== "label") {
      console.error(
        "  Could not publish this restart to the drive ledger, so a takeover would not see it: stopping.",
      );
      driverRuntime.stopLeftWork = await measureStop();
      return {
        kind: "stop",
        detail: `could not publish the transient provider transport reset restart to the drive ledger; ${TRANSPORT_RETRY_SETTING} cannot be enforced across a takeover`,
      };
    }
    console.error(
      `  Restarting: transport retry ${restart.taken} of ${context.transportRetryBudget} for this drive (${TRANSPORT_RETRY_SETTING}). The leftovers stay in the tree for the next pass.`,
    );
    context.passNotice = transportNotice(round, reset, leftovers, passName);
    context.inheritedHead = inheritedHeadOf(leftovers);
    context.inheritsOperation =
      leftovers.operation !== null || !leftovers.operationProbed;
    // A failed pass is not a completed one: it must not count toward the
    // stall streak, which compares the gates around COMPLETED passes.
    context.prevFingerprint = null;
    context.noopRounds = 0;
    return { kind: "continue" };
  }
  const detail = `the ${TRANSPORT_BUDGET_SPENT} (${TRANSPORT_RETRY_SETTING}=${context.transportRetryBudget}; ${restart.taken} restart(s) already taken by this drive)`;
  console.error(
    `  The ${TRANSPORT_BUDGET_SPENT} (${context.transportRetryBudget}, ${TRANSPORT_RETRY_SETTING}; ${restart.taken} restart(s) already taken by this drive): stopping.`,
  );
  console.error(
    "  Before re-arming, settle what the pass left: `git status --short`.",
  );
  driverRuntime.stopLeftWork = await measureStop();
  return { kind: "stop", detail };
}
