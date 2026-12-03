/**
 * What a drive's need takes from the drive's closing report. `drive.ts`
 * writes its report when it stops, and the wrapper keeps it on the launch
 * record that started that driver, a re-arm or a takeover
 * (`closing-report-store.ts`). A need the plan raises on the drive's stop
 * (a park, a stop with no known cause, a stop for a person) reads the
 * report of the launch whose driver wrote that stop, never an earlier one,
 * and carries its `concluded` into the need's evidence, and its `question`
 * while the park it asks about is still unanswered, so *What needs you*
 * shows them as it does for a pickup or a follow-up. A drive's report frames a decision only at a park, and
 * copies it from the parked item the need already lists among its
 * decisions, so the need takes no second copy of it. A stop no launch of
 * this host's started, or a launch that left no report, adds nothing.
 */
import { asQuestion } from "../../skills/drive-pr/scripts/lib/driver/closing-report.ts";
import { parseMs } from "../../shared/time.ts";
import { refusedBeforeStage } from "./cancellation.ts";
import { isDrive, type ReadRecord } from "./launches.ts";
import { reportEvidence } from "./report-needs.ts";
import type { ParkedItem } from "../../skills/drive-pr/scripts/lib/state/park-frame.ts";
import type { DrivenPr, WaitingPark } from "./types.ts";

/** How long after its ledger's last write a stopped driver's wrapper may still be recorded exiting. */
const EXIT_SLACK_MS = 60_000;

/**
 * This machine's latest drive launch of the pull request, when it produced
 * the stop its ledger shows: it ended with the ledger's exit, and the
 * ledger was last written between its launch and its exit, and the driver
 * that wrote it started inside that span (when the ledger names its start),
 * so its ended row holds the stop. A stop written after the exit, or by a
 * driver that started outside the launch, is another driver's: `null`.
 */
export function stoppingLaunch(
  pr: DrivenPr,
  launches: readonly ReadRecord[],
): ReadRecord | null {
  // A launch its wrapper refused before the stage ran nothing and wrote no report.
  const latest = launches
    .filter(
      (r) =>
        isDrive(r.record) &&
        r.record.pr === pr.number &&
        !refusedBeforeStage(r),
    )
    .sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt))
    .at(-1);
  if (
    latest === undefined ||
    latest.state.kind !== "ended" ||
    latest.state.exit.code !== (pr.evidence.exit ?? null)
  )
    return null;
  const from = parseMs(latest.record.createdAt);
  const to = parseMs(latest.state.exit.at);
  const beat = parseMs(String(pr.evidence.heartbeat));
  const started =
    typeof pr.evidence.started === "string"
      ? parseMs(pr.evidence.started)
      : null;
  if (started !== null && !(started >= from && started <= to)) return null;
  return Number.isFinite(beat) && beat >= from && beat <= to + EXIT_SLACK_MS
    ? latest
    : null;
}

/**
 * Whether the report's question still waits: a park the drive still waits
 * on frames it as its decision, or the question names that park's item, as
 * the driver writes one for a park it framed no decision for. A question a
 * person already answered, while the drive stays parked on another, does not.
 */
function stillAsked(
  question: string,
  waiting: readonly WaitingPark[],
): boolean {
  return waiting.some(
    (park) =>
      park.decision?.call.question === question ||
      question.includes(`${park.kind} ${park.key}:`) ||
      (park.reason !== undefined &&
        asQuestion({
          kind: park.kind,
          key: park.key,
          reason: park.reason,
        } as ParkedItem) === question),
  );
}

/**
 * The evidence a drive's need carries of the stopping launch's report: what
 * it concluded, and the question it asks while one of `waiting`, the parks
 * still unanswered, asks it; nothing without a report.
 */
export function driveReportEvidence(
  stop: ReadRecord | null,
  waiting: readonly WaitingPark[] = [],
): {
  concluded?: string;
  question?: string;
} {
  const kept = stop?.report;
  if (kept == null) return {};
  const question = kept.report.question;
  return {
    ...reportEvidence(kept),
    ...(question === undefined || !stillAsked(question, waiting)
      ? {}
      : { question }),
  };
}
