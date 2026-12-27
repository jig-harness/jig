/**
 * Whether a merged issue may close, or a step outside the code is still owed.
 * One rule for every path that closes a merged issue: the Hub's follow-up and
 * the post-merge move of `do-item`, `followup` and `work-batch`.
 *
 * The issue's own evidence decides whether anything is owed: the
 * manual-operations label, an unticked box under the issue's operator
 * checklist, or labels or a description the tracker did not show. An issue
 * that owes nothing closes without asking the repository's ops check.
 *
 * Where a step is owed and the repository sets `plan_epic.ops_check_command`,
 * its answer decides: the issue closes only on complete, with evidence. The
 * command reads the repository's own record of such steps, so a complete
 * answer also settles the label and the checklist.
 *
 * An issue that may not close parks in `ops_pending`.
 */
import type { OpsCheck } from "./ops-check.ts";
import { isRecord } from "./guards.ts";
import { headingKey } from "./spec/markdown.ts";

/** The headings an issue lists its operator steps under. */
const CHECKLISTS = new Set(["operator checklist", "manual steps"]);
const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"];
const LISTS = new Set(["ul", "ol"]);

const partsOf = (node: Record<string, unknown>): unknown[] => {
  const children = isRecord(node.props) ? node.props.children : undefined;
  return Array.isArray(children) ? children : [children];
};

function visibleText(node: unknown): string {
  if (typeof node === "string") return node.startsWith("<!--") ? "" : node;
  if (!isRecord(node) || LISTS.has(String(node.type)) || node.type === "html")
    return "";
  return partsOf(node).map(visibleText).join("");
}

function collectSteps(node: unknown, steps: string[]): void {
  if (!isRecord(node)) return;
  if (node.type === "li") {
    if (isRecord(node.props) && node.props.checked === false)
      steps.push(visibleText(node).trim() || "(a step without a text)");
  } else if (!LISTS.has(String(node.type))) return;
  for (const part of partsOf(node)) collectSteps(part, steps);
}

/** What the rule reads of an issue. */
export interface MergedIssue {
  readonly labels: readonly string[];
  readonly body: string;
  readonly labelsIncomplete?: boolean;
  /** The description could not be read in full, which is not an empty one. */
  readonly bodyIncomplete?: boolean;
}

/** Why an issue may not close, and the steps its checklist still lists. */
export interface OwedStep {
  readonly why: string;
  readonly steps: readonly string[];
}

export type ClosingAnswer =
  | { readonly closes: true; readonly checked?: true }
  | ({ readonly closes: false } & OwedStep);

/** The text of each unticked box below the issue's operator checklist. */
export function untickedSteps(body: string): string[] {
  const steps: string[] = [];
  /** The level of the checklist's heading, 0 outside one. */
  let level = 0;
  // Bun's CommonMark parser classifies headings, task items, quotes, code
  // and HTML together, so only visible lists under a document heading count.
  const document: unknown = Bun.markdown.react(body);
  if (!isRecord(document)) return steps;
  for (const block of partsOf(document)) {
    if (!isRecord(block)) continue;
    const heading = HEADINGS.indexOf(String(block.type)) + 1;
    if (heading > 0) {
      if (CHECKLISTS.has(headingKey(visibleText(block)))) level = heading;
      else if (heading <= level) level = 0;
    } else if (level > 0) collectSteps(block, steps);
  }
  return steps;
}

/** The step that the issue itself says is owed, if it says so. */
export function owedStep(
  { labels, body, labelsIncomplete, bodyIncomplete }: MergedIssue,
  manualOpsLabel: string,
): OwedStep | undefined {
  const steps = untickedSteps(body);
  if (labelsIncomplete)
    return { why: "the tracker did not show all its labels", steps };
  if (bodyIncomplete)
    return { why: "the tracker did not show its description in full", steps };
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

/**
 * Whether the issue may close. An issue that owes nothing closes without
 * calling `ask`; where the issue's own evidence shows a step is owed, `ask`
 * runs the repository's ops check, where it has one.
 */
export async function closingAnswer(
  issue: MergedIssue,
  manualOpsLabel: string,
  ask?: () => Promise<OpsCheck>,
): Promise<ClosingAnswer> {
  const owed = owedStep(issue, manualOpsLabel);
  if (!owed) return { closes: true };
  if (!ask) return { closes: false, ...owed };
  const answer = await ask();
  if (answer.status === "complete") return { closes: true, checked: true };
  return {
    closes: false,
    why:
      answer.status === "incomplete"
        ? "the repository's ops check says that a step is not complete"
        : "the repository's ops check gave no usable answer",
    steps: owed.steps,
  };
}
