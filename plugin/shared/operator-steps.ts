/**
 * Whether a merged issue may close, or a step outside the code is still owed.
 * One rule for every path that closes a merged issue: the Hub's follow-up and
 * the post-merge move of `do-item`, `followup` and `work-batch`.
 *
 * - Where the repository sets `plan_epic.ops_check_command`, its answer
 *   decides: the issue closes only on complete, with evidence. The command
 *   reads the repository's own record of such steps, so a complete answer
 *   also settles the label and the checklist.
 * - Elsewhere the manual-operations label, or an unticked box under the
 *   issue's operator checklist, means a step is owed.
 *
 * An issue that may not close parks in `ops_pending`.
 */
import type { OpsCheck } from "./ops-check.ts";
import { HEADING, headingKey, markdownLines } from "./spec/markdown.ts";

/** The headings an issue lists its operator steps under. */
const CHECKLISTS = new Set(["operator checklist", "manual steps"]);
const UNTICKED = /^\s*(?:(?:[-*+]|\d+[.)])\s+)+\[ \](?:\s+(.*))?$/;

/** What the rule reads of an issue. */
export interface MergedIssue {
  readonly labels: readonly string[];
  readonly body: string;
}

/** Why an issue may not close, and the steps its checklist still lists. */
export interface OwedStep {
  readonly why: string;
  readonly steps: readonly string[];
}

export type ClosingAnswer =
  | { readonly closes: true; readonly evidence?: string }
  | ({ readonly closes: false } & OwedStep);

/** The text of each unticked box below the issue's operator checklist. */
export function untickedSteps(body: string): string[] {
  const steps: string[] = [];
  /** The level of the checklist's heading, 0 outside one. */
  let level = 0;
  for (const { line, kind, quoted, inItem } of markdownLines(body)) {
    if (quoted) continue;
    if (kind === "heading" && !inItem) {
      const [, marks = "", title = ""] = HEADING.exec(line) ?? [];
      const isChecklist = CHECKLISTS.has(
        headingKey(title.replace(/\s+#+\s*$/, "")),
      );
      if (isChecklist) level = marks.length;
      else if (marks.length <= level) level = 0;
    } else if (level > 0 && kind === "text") {
      const box = UNTICKED.exec(line);
      if (box) steps.push(box[1]?.trim() || "(a step without a text)");
    }
  }
  return steps;
}

/** The step that the issue itself says is owed, if it says so. */
export function owedStep(
  { labels, body }: MergedIssue,
  manualOpsLabel: string,
): OwedStep | undefined {
  const steps = untickedSteps(body);
  const want = manualOpsLabel.trim().toLowerCase();
  if (labels.some((label) => label.trim().toLowerCase() === want))
    return {
      why: steps.length
        ? `it carries the label ${manualOpsLabel}`
        : `it carries the label ${manualOpsLabel} and lists no open operator step. Add the steps to its description, or remove the label once none is owed`,
      steps,
    };
  return steps.length
    ? { why: "its operator checklist has unticked boxes", steps }
    : undefined;
}

/** Whether the issue may close. `ask` runs the repository's ops check, where it has one. */
export async function closingAnswer(
  issue: MergedIssue,
  manualOpsLabel: string,
  ask?: () => Promise<OpsCheck>,
): Promise<ClosingAnswer> {
  if (!ask) {
    const owed = owedStep(issue, manualOpsLabel);
    return owed ? { closes: false, ...owed } : { closes: true };
  }
  const answer = await ask();
  if (answer.status === "complete")
    return { closes: true, evidence: answer.evidence };
  return {
    closes: false,
    why:
      answer.status === "incomplete"
        ? `the repository's ops check says that a step is not complete${answer.evidence === null ? "" : `: ${answer.evidence}`}`
        : `the repository's ops check gave no answer: ${answer.reason}`,
    steps: untickedSteps(issue.body),
  };
}
