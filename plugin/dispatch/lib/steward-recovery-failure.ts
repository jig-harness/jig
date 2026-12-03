/** Evidence of a temporary tool failure on an ended pass. The proposal's reason cannot supply it. */
import { pickupClaimed } from "./actions/pickup-hold.ts";
import type { ReadRecord } from "./launches.ts";
import { latestPickupFor } from "./pickup-host-fault.ts";
import { questionOf } from "./session.ts";
import type { Action } from "./types.ts";

function stoppedWithoutQuestion(run: ReadRecord): boolean {
  const report = run.report?.report;
  return (
    run.framed === undefined &&
    report?.decision === undefined &&
    report?.question === undefined &&
    questionOf(run.state) === null
  );
}

function recoverableExit(run: ReadRecord): boolean {
  return (
    run.state.kind === "ended" &&
    run.state.agent === undefined &&
    run.state.exit.wallUnrecorded !== true &&
    (run.result === null || run.result === "failed") &&
    run.unwritten === undefined &&
    run.refusal == null &&
    stoppedWithoutQuestion(run)
  );
}

/** A tool-failed report needs positive evidence of a transient failure. */
export function transientToolFailure(run: ReadRecord): boolean {
  const kept = run.report;
  // The steward can fill in a missing report for display. Only the failed
  // pass's own report can supply evidence for a recovery proposal.
  if (kept?.by !== "agent") return false;
  const { report } = kept;
  return (
    report.cause === "tool-failed" &&
    /\b(?:forge|tracker|GitHub|gh|network|CLI|HTTP|API)(?: (?:request|call|read|query|write|connection|command|service))? (?:timed out|was temporarily unavailable|failed(?::| with) (?:a )?(?:timeout|connection (?:reset|refused)|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN))\b/i.test(
      report.concluded,
    ) &&
    recoverableExit(run)
  );
}

export function recoverablePickupFailure(run: ReadRecord): boolean {
  if (
    run.record.action !== "pickup" ||
    run.state.kind !== "ended" ||
    !recoverableExit(run)
  )
    return false;
  const startup = run.state.exit.startup;
  return (
    startup === "sign-in" ||
    startup === "quota" ||
    startup === "breaker" ||
    transientToolFailure(run)
  );
}

/** Match the stop to the latest unreleased pickup in this repository. */
export function recoverablePickupStop(
  slug: string,
  records: readonly ReadRecord[],
  action: Action,
): boolean {
  const latest = latestPickupFor(
    action.target,
    records.filter((row) => row.record.repo === slug),
  );
  return (
    latest !== undefined &&
    latest.record.id === action.evidence.record &&
    pickupClaimed(latest.record, action.target) &&
    recoverablePickupFailure(latest)
  );
}
