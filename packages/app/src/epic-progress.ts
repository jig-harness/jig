// Scope: how far each epic is, counted from the issues a viewer may see. An
// epic is what the tracker names as one, or an issue that others are part of.
import type { ViewerRowUpdate, WorkflowState } from "@jig/protocol/contract";
import { collectIssues, type EpicIssue, issueIdentity } from "./epic-graph.ts";
import { hostedIssue } from "./personal-write.ts";

/** Where an issue stands. A tracker without a workflow says only that it is
 * open, so `open` and `unknown` are no state of any tracker. */
export type Step = WorkflowState | "open" | "unknown";

export interface EpicChild {
  readonly issue: EpicIssue;
  readonly step: Step;
}
export interface EpicWait {
  readonly from: EpicIssue;
  readonly to: EpicIssue;
}
export interface Epic {
  readonly id: string;
  readonly name: string;
  readonly children: readonly EpicChild[];
  /** What must finish before a child can start, where both are visible. */
  readonly waits: readonly EpicWait[];
  /** Whether a child may wait for something these do not tell. */
  readonly partialWaits: boolean;
}

const ended = (step: Step) => step === "done" || step === "cancelled";

/** The step an issue says it is at, before its blockers are asked. */
function statedStep({ workflowState, state }: EpicIssue): Step {
  if (workflowState) return workflowState;
  if (state === "running") return "in-progress";
  return state === undefined || state === "closed" ? "unknown" : "open";
}

function waitsOf(issue: EpicIssue, issues: ReadonlyMap<string, EpicIssue>) {
  const waits: EpicWait[] = [];
  let partial = !issue.blockedBy;
  // The Hub drops a GitHub issue that closes, and names no blocker of one at
  // all when the viewer may not see each. So one that is gone has closed.
  const closes = hostedIssue({ workId: issue.workId, issueRef: issue.ref });
  for (const ref of issue.blockedBy ?? []) {
    const from = issues.get(issueIdentity(ref));
    const step = from ? statedStep(from) : "unknown";
    if (!from) partial ||= !closes;
    else if (step === "unknown") partial = true;
    else if (!ended(step)) waits.push({ from, to: issue });
  }
  return { waits, partial };
}

function epicOf({ ref, epicId, parentIssueId }: EpicIssue) {
  if (epicId)
    return JSON.stringify([
      "epic",
      ref.trackerInstanceId,
      ref.namespace,
      epicId,
    ]);
  return parentIssueId
    ? issueIdentity({ ...ref, issueId: parentIssueId })
    : undefined;
}

/** An epic is called by its own issue's title, where the viewer sees it. The
 * ID of a parent alone says nothing to a person. */
function nameOf(
  id: string,
  { epicId, ref }: EpicIssue,
  issues: ReadonlyMap<string, EpicIssue>,
): string | undefined {
  if (!epicId) return issues.get(id)?.title;
  for (const issue of issues.values())
    if (
      issue.issueKey === epicId &&
      issue.ref.namespace === ref.namespace &&
      issue.ref.trackerInstanceId === ref.trackerInstanceId
    )
      return issue.title ?? epicId;
  return epicId;
}

function epicFrom(
  id: string,
  name: string,
  members: readonly EpicIssue[],
  issues: ReadonlyMap<string, EpicIssue>,
): Epic {
  const waits: EpicWait[] = [];
  let partialWaits = false;
  const children = members.map((issue) => {
    const step = statedStep(issue);
    if (ended(step)) return { issue, step };
    const found = waitsOf(issue, issues);
    waits.push(...found.waits);
    partialWaits ||= found.partial;
    return {
      issue,
      step: step === "open" && found.waits.length ? "blocked" : step,
    } as const;
  });
  return { id, name, children, waits, partialWaits };
}

/** The epics of these rows by name. One nobody can name is left out. */
export function epicsOf(rows: Iterable<ViewerRowUpdate>): Epic[] {
  const { issues } = collectIssues(rows);
  const groups = new Map<string, EpicIssue[]>();
  for (const issue of issues.values()) {
    const id = epicOf(issue);
    if (!id) continue;
    const members = groups.get(id) ?? [];
    members.push(issue);
    groups.set(id, members);
  }
  const epics: Epic[] = [];
  for (const [id, members] of groups) {
    const [first] = members;
    const name = first && nameOf(id, first, issues);
    if (name) epics.push(epicFrom(id, name, members, issues));
  }
  return epics.sort((a, b) => a.name.localeCompare(b.name));
}

/** The epic with the most left to do, which is the one to show first. */
export function busiest(epics: readonly Epic[]): Epic | undefined {
  const left = ({ children }: Epic) =>
    children.filter(({ step }) => !ended(step)).length;
  return epics.reduce<Epic | undefined>(
    (most, epic) => (most && left(most) >= left(epic) ? most : epic),
    undefined,
  );
}
