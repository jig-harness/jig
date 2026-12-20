/** The report projects the acceptance facts once, for the launch stage and the person's needs. */
import type { EpicAcceptanceMetaPayload } from "../../shared/epic-closure.ts";
import {
  acceptanceDecision,
  type EpicAcceptanceDecision,
} from "./epic-acceptance-decision.ts";
import type { EpicAcceptanceInspection } from "./sources/epic-acceptance-inspection.ts";
import type { OpenedRepo } from "./tick-observe.ts";
import type { Tracked } from "./tick-tracker.ts";
import type { Unplaced } from "./types.ts";
import type { LineDecision } from "./dashboard-contract.ts";

export function epicAcceptanceEnabled(
  opened: Pick<OpenedRepo, "owner" | "stages">,
): boolean {
  return opened.owner && opened.stages.has("epic-accept");
}

function statusEntries(meta: EpicAcceptanceMetaPayload): string {
  const { plan, roadmap } = meta.statusEntries;
  const entries = [plan, roadmap].flatMap((entry) =>
    entry == null
      ? []
      : [
          `${entry.path} (${entry.heading}) ${entry.present ? "still lists the epic" : "has removed the epic"}`,
        ],
  );
  return entries.length === 0
    ? "The report names no plan or roadmap entries for this epic."
    : entries.map((entry) => `${entry}.`).join(" ");
}

function needReason(
  key: string,
  decision: Extract<EpicAcceptanceDecision, { kind: "need" }>,
): string {
  if (decision.cause === "epic-acceptance-needed")
    return `Run /jig:accept-epic ${key} because ${decision.reason}.`;
  if (decision.cause === "epic-acceptance-rejected")
    return "The report names unmet acceptance criteria. Decide whether to approve its proposed gap issues, revise the criteria, or request a fresh acceptance pass when the evidence changes.";
  const meta = decision.verdict.meta;
  if (decision.cause === "epic-acceptance-ready")
    return `Review the acceptance report and authorize closure with epic-sweep.ts --close-accepted. ${statusEntries(meta)}`;
  const tails = [...meta.children.personTails, ...meta.children.ordinaryTails];
  const extract = tails.length === 0 ? "" : ` Extract ${tails.join(", ")}.`;
  return `Review the report and authorize epic-sweep.ts --settle-followups.${extract} ${statusEntries(meta)} Clean up the remaining entries and run a fresh acceptance review before closing the epic.`;
}

function needRow(
  { issue }: EpicAcceptanceInspection,
  need: Extract<EpicAcceptanceDecision, { kind: "need" }>,
): Unplaced {
  return {
    target: issue.identifier,
    title: issue.title,
    url:
      need.cause === "epic-acceptance-needed"
        ? issue.url
        : (need.verdict.comment.url ?? issue.url),
    record: "tracker",
    cause: need.cause,
    reason: needReason(issue.identifier, need),
  };
}

function planEpic(
  opened: OpenedRepo,
  epic: EpicAcceptanceInspection,
  nowMs: number,
): void {
  const { report } = opened;
  const { issue } = epic;
  const key = issue.identifier;
  const decision = acceptanceDecision(
    epic.comments,
    epic.binding,
    nowMs,
    // The owner starts the passes, so another host asks nobody for one.
    !opened.owner || epicAcceptanceEnabled(opened),
  );
  if (decision.kind === "wait") return;
  if (decision.kind === "launch") {
    if (!opened.owner) return;
    if (epic.trusted !== true && decision.requestUrl === null) {
      if (epic.trusted === false)
        report.unplaced.push(
          needRow(epic, {
            kind: "need",
            cause: "epic-acceptance-needed",
            reason:
              "no repository writer is known to have assigned the epic, so no pass starts by itself",
          }),
        );
      return;
    }
    if (epic.stale === true) return;
    report.actions.push({
      stage: "epic-accept",
      record: "tracker",
      target: key,
      reason:
        decision.requestUrl === null
          ? `run /jig:accept-epic ${key} for its finished scope`
          : `run /jig:accept-epic ${key} on the person's request`,
      evidence: {
        ...epic.binding,
        title: issue.title,
        url: issue.url,
        requestUrl: decision.requestUrl,
      },
    });
    return;
  }
  report.unplaced.push(needRow(epic, decision));
}

export function planEpicAcceptances(
  opened: OpenedRepo,
  tracked: Tracked,
  nowMs: number,
): void {
  for (const epic of tracked.epicAcceptances ?? [])
    planEpic(opened, epic, nowMs);
}

/** Approval of gap work, changed criteria or another review stays with the person. */
export function epicRejectionDecision(repo: string, key: string): LineDecision {
  const question = `How should ${key} proceed after its acceptance review?`;
  return {
    key: "epic-accept",
    kind: "finding",
    lines: [question],
    question,
    recommendation: null,
    decisionClass: "reopen-or-waive",
    options: [
      {
        name: "Approve gap work",
        changes:
          "Approve the report's proposed gap issues for filing and planning.",
        costs: null,
        recommended: false,
      },
      {
        name: "Revise the criteria",
        changes:
          "Change the epic's acceptance criteria to reflect the approved scope.",
        costs: null,
        recommended: false,
      },
      {
        name: "Request another pass",
        changes: "Review again when evidence outside the tracker has changed.",
        costs: null,
        recommended: false,
      },
    ],
    steps: [
      `Read the acceptance report. Preview a requested re-run with jig send pickup@${repo} ${key} accept --dry-run.`,
    ],
  };
}
