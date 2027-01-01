import { isOptionalCutEscalationRound } from "./round-paths.ts";
import { isLaunchId } from "../../../../shared/launch-id.ts";
import { isOptionalDrivenBranch } from "./driven-branch.ts";
import { isOptionalTakeovers } from "./takeover.ts";
import { isOptionalDecisions } from "./decisions.ts";
import { isOptionalEvents } from "./events.ts";
import { isOptionalCiActions } from "./ci-actions.ts";
import { isOptionalRulings } from "./rulings.ts";
import { isOptionalRetryCount } from "./deadline-retries.ts";
import { isOptionalTargetedChecks } from "./targeted-checks.ts";
import { isOptionalLadderVerdicts } from "./ladder-verdict-model.ts";
import { isOptionalResolvedParks } from "./resolution-receipt.ts";
import { isOptionalCircuit } from "./circuit-breaker.ts";
import { isOptionalLedgerRoundEvidence } from "./ledger-round-evidence.ts";
import { isOptionalSevereDeclines } from "./severe-decline-model.ts";
import { isOptionalSummaryAnswers } from "./summary-answer-model.ts";

/**
 * The fields a stored state may lack: absent, or well-formed. The round
 * records are not among them: they are telemetry, which the store leaves out
 * when it does not read (`round-records.ts`) and which refuses no state.
 */
export function hasUsableOptionalFields(s: Record<string, unknown>): boolean {
  return [
    isOptionalDrivenBranch(s.drivenBranch),
    s.admittedLaunch === undefined || isLaunchId(s.admittedLaunch),
    isOptionalTakeovers(s.takeovers),
    isOptionalRetryCount(s.deadlineRetries),
    isOptionalRetryCount(s.transportRetries),
    isOptionalRetryCount(s.roundsGranted),
    isOptionalTargetedChecks(s.targetedChecks),
    isOptionalCircuit(s),
    isOptionalDecisions(s.decisions),
    isOptionalEvents(s.events),
    isOptionalCiActions(s.ciActions),
    isOptionalRulings(s.rulings),
    isOptionalSevereDeclines(s.severeDeclines),
    isOptionalLadderVerdicts(s.ladderVerdicts),
    isOptionalSummaryAnswers(s.summaryAnswers),
    isOptionalResolvedParks(s.resolvedParks),
    isOptionalLedgerRoundEvidence(s.roundEvidence, s.rounds),
    isOptionalCutEscalationRound(s.cutEscalationRound, s.rounds),
    s.summaryAnswersLost === undefined ||
      typeof s.summaryAnswersLost === "boolean",
    s.resolvedParksLost === undefined ||
      typeof s.resolvedParksLost === "boolean",
    s.churnEvidenceLost === undefined ||
      typeof s.churnEvidenceLost === "boolean",
    s.churnAckRound === undefined ||
      (typeof s.churnAckRound === "number" &&
        Number.isInteger(s.churnAckRound) &&
        s.churnAckRound >= 0 &&
        typeof s.rounds === "number" &&
        s.churnAckRound <= s.rounds),
    s.ledgerGeneration === undefined ||
      (typeof s.ledgerGeneration === "number" &&
        Number.isInteger(s.ledgerGeneration) &&
        s.ledgerGeneration >= 0),
  ].every(Boolean);
}
