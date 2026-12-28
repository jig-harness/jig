/**
 * The outcome check study's text report: what was captured, whether an
 * outcome check is owed, the one outcome record, the comparable windows,
 * the observation, the verdict and an independent reviewer's
 * recommendation with no automatic reversal.
 */
import type { Admission, WindowMeasures } from "./admission.ts";
import type { Goal } from "./handoff.ts";
import type { ReviewRecommendation } from "./review.ts";
import type { StudyReport } from "./study.ts";
import type { Verdict } from "./verdict.ts";
import { isoFromMs } from "../../plugin/shared/time.ts";

function shown(value: number): string {
  return String(Number(value.toFixed(6)));
}

function measures(measures: WindowMeasures): string {
  const share =
    measures.conflictShare === null
      ? "not recorded"
      : shown(measures.conflictShare);
  const wait =
    measures.validationWaitMinutes === null
      ? "not recorded"
      : `${shown(measures.validationWaitMinutes)} min`;
  const work =
    measures.completedWork === null
      ? "not recorded"
      : `${shown(measures.completedWork)} ${measures.denominator?.trim() || "completed work"}`;
  return `conflict share ${share}; validation waits ${wait}; completed work ${work}`;
}

function goalLines(goal: Goal): string[] {
  return [
    `Goal: ${goal.effect} (scope: ${goal.scope})`,
    `Owner: ${goal.owner}`,
    `Baseline: ${shown(goal.baseline.value)} ${goal.baseline.unit} over ${isoFromMs(goal.baseline.window.fromMs)} to ${isoFromMs(goal.baseline.window.toMs)}; expected ${goal.direction}; tolerance for regressions ${shown(goal.regressionTolerance)}`,
    `Comparison window: ${isoFromMs(goal.comparisonWindow.fromMs)} to ${isoFromMs(goal.comparisonWindow.toMs)}; due ${isoFromMs(goal.dueDateMs)}`,
    `Reconsider when: ${goal.reconsider.join("; ")}`,
  ];
}

function admissionLine(verdict: Verdict, windows: Admission | null): string {
  const detail =
    windows === null
      ? ""
      : `baseline ${measures(windows.baseline)}; follow-up ${measures(windows.followUp)}`;
  if (verdict.admission.comparable)
    return detail === ""
      ? "Admission: comparable"
      : `Admission: comparable — ${detail}`;
  const problems = verdict.admission.problems.join("; ") || "not recorded";
  return detail === ""
    ? `Admission: not comparable — ${problems}`
    : `Admission: not comparable — ${problems}; ${detail}`;
}

function reviewLine(review: ReviewRecommendation): string {
  const suggested = `the verdict alone suggests ${review.suggested}`;
  if (review.recommendation !== null) {
    const teams =
      review.teams.length === 0 ? "" : ` (teams: ${review.teams.join(", ")})`;
    const note =
      review.teams.length === 0
        ? "name differs from owner; no reviewer teams declared and membership is not checked against a directory"
        : "declared teams did not name the owner; membership is not checked against a directory";
    return `Review: reviewer ${review.reviewer ?? "unknown"}${teams} recommends ${review.recommendation}; independence ${review.independence} (${note}); ${suggested}; no automatic reversal`;
  }
  return `Review: no recommendation — ${review.problems.join("; ")}; ${suggested}; no automatic reversal`;
}

function deliveryLine(report: StudyReport): string {
  if (report.delivery === null) return "";
  return `Delivery closure: ${report.delivery.passed ? "passed" : "failed"} (${report.delivery.evidence.join(", ") || "no evidence"}); separate from this measurement`;
}

function reopenedLine(report: StudyReport): string {
  if (report.reopening === null) return "";
  const reopened =
    report.reopening.reopened.length === 0
      ? "none"
      : report.reopening.reopened.join(", ");
  return `Reopened findings: ${reopened}; no fix triggered`;
}

/** Render the study report as plain text. */
export function renderStudy(report: StudyReport): string {
  const lines: string[] = [
    report.source === "demonstration"
      ? `Outcome check study — demonstration: ${report.scenario}`
      : "Outcome check study — handoff record",
    "",
    report.source === "demonstration"
      ? "Demo: a demonstration on synthetic records; it observes no line."
      : "Record: a read-only study of one handoff; it changes nothing.",
  ];
  if (!report.captured.valid) {
    lines.push("", "Invalid handoff:");
    for (const problem of report.captured.problems) lines.push(`- ${problem}`);
    return `${lines.join("\n")}\n`;
  }
  if (!report.owed || report.goal === null) {
    lines.push("", `Outcome check owed: no — ${report.reason ?? ""}`);
    return `${lines.join("\n")}\n`;
  }
  lines.push("", ...goalLines(report.goal));
  lines.push(
    "Capture timing: unverified — the record does not show when its fields were written",
  );
  if (report.link !== null)
    lines.push(
      `Outcome record: ${report.link.key} — simulated link; no Procedures store was read, and a replay in this run added no second record (${report.link.records} record)`,
    );
  const delivery = deliveryLine(report);
  if (delivery !== "") lines.push(delivery);
  if (report.verdict !== null)
    lines.push(
      admissionLine(report.verdict, report.admissionWindows),
      `Observations: ${report.verdict.liveObservations} live inside the comparison window; ${report.verdict.historicalReplayed} historical replay ignored for a live verdict`,
      `Verdict: ${report.verdict.status} — ${report.verdict.reason}`,
    );
  const reopened = reopenedLine(report);
  if (reopened !== "") lines.push(reopened);
  if (report.review !== null) lines.push(reviewLine(report.review));
  if (
    report.delivery?.passed === true &&
    report.verdict?.status === "regressed"
  )
    lines.push(
      "Note: the deployment passed while the outcome regressed; no automatic reversal follows.",
    );
  return `${lines.join("\n")}\n`;
}
