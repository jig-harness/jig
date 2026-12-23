// Scope: how far each epic is, counted from the issues a viewer may see. An
// epic is what the tracker names as one, or an issue that others are part of.
import type { ViewerRowUpdate, WorkflowState } from "@jig/protocol/contract";
import {
  collectIssues,
  type EpicIssue,
  issueIdentity,
  issueWorkId,
  parentIssueOf,
} from "./epic-graph.ts";
import { hostedIssue } from "./personal-write.ts";
import { relayHref } from "./routes.ts";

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
  /** What people call it by in its tracker. */
  readonly key: string;
  /** Its own record, where the viewer sees one. */
  readonly own: ViewerRowUpdate | undefined;
  /** Its repository, or that of all its children where it has no record. */
  readonly repoId: string | undefined;
  readonly href: string;
  readonly children: readonly EpicChild[];
  /** What must finish before a child can start, where both are visible. */
  readonly waits: readonly EpicWait[];
  /** Whether a child may wait for something these do not tell. */
  readonly partialWaits: boolean;
}

/** A forge's issue key is a bare number, which says little on its own. */
export const issueLabel = (key: string) => key.replace(/^(?=\d+$)/, "#");

const ended = (step: Step) => step === "done" || step === "cancelled";

/** The step an issue says it is at, before its blockers are asked. */
function statedStep({ workflowState, state }: EpicIssue): Step {
  if (state === "running" && (!workflowState || !ended(workflowState)))
    return "in-progress";
  if (workflowState) return workflowState;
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

function epicOf(issue: EpicIssue) {
  const { ref, epicId } = issue;
  if (epicId)
    return JSON.stringify([
      "epic",
      ref.trackerInstanceId,
      ref.namespace,
      epicId,
    ]);
  const parent = parentIssueOf(issue);
  return parent && issueIdentity(parent);
}

type Named = Pick<Epic, "name" | "key" | "own" | "href">;

/** An epic that only its ID is known of. */
const unseen = (epicId: string): Named => ({
  name: epicId,
  key: issueLabel(epicId),
  own: undefined,
  href: relayHref("epic", undefined, epicId),
});

/** An epic is called by its own issue's title, where the viewer sees it. The
 * ID of a parent alone says nothing to a person. */
function identityOf(
  id: string,
  { epicId, ref }: EpicIssue,
  issues: ReadonlyMap<string, EpicIssue>,
): Named | undefined {
  const issue = epicId
    ? [...issues.values()].find(
        ({ issueKey, ref: other }) =>
          issueKey === epicId &&
          other.namespace === ref.namespace &&
          other.trackerInstanceId === ref.trackerInstanceId,
      )
    : issues.get(id);
  const name = issue?.title ?? epicId;
  if (!name) return undefined;
  return {
    name,
    key: issueLabel(epicId ?? issue?.issueKey ?? ""),
    own: issue?.row,
    // Only a tracker that names its epics has a page for each.
    href: epicId
      ? relayHref("epic", undefined, epicId)
      : relayHref("work", issue?.workId),
  };
}

const isOpen = ({ issue, step }: EpicChild) =>
  !ended(step) && issue.closedAtMs == null && issue.state !== "closed";

/** An epic whose own issue nobody sees, as the Hub drops one that closed. It
 * is called by its number, or by a child where its tracker gives it none. */
function untitled(issue: EpicIssue): Named {
  const parent = parentIssueOf(issue);
  const issueId = parent?.issueId ?? "";
  const key = /^\d+$/.test(issueId)
    ? issueLabel(issueId)
    : `Parent of ${issueLabel(issue.issueKey)}`;
  return {
    name: key.startsWith("#") ? `Epic ${key}` : key,
    key,
    own: undefined,
    href: relayHref("work", parent && issueWorkId(parent)),
  };
}

const common = (names: ReadonlySet<string | undefined>) =>
  names.size === 1 ? [...names][0] : undefined;

function epicFrom(
  id: string,
  named: Named,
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
  const local = members.filter(({ parentIssueRef }) => !parentIssueRef);
  const repoId =
    named.own?.repoId ?? common(new Set(local.map(({ row }) => row?.repoId)));
  return { id, ...named, repoId, children, waits, partialWaits };
}

/** The epics of these rows by name. One whose own issue is not seen stays
 * while a child of it is open. */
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
    if (!first) continue;
    const named = identityOf(id, first, issues);
    const epic = epicFrom(id, named ?? untitled(first), members, issues);
    if (named || epic.children.some(isOpen)) epics.push(epic);
  }
  return epics.sort((a, b) => a.name.localeCompare(b.name));
}

/** How many children are done, under way and still to do. */
export function epicSteps({ children }: Epic) {
  const count = (...steps: Step[]) =>
    children.filter(({ step }) => steps.includes(step)).length;
  const done = count("done");
  const started = count("in-progress");
  const waiting = count("queued", "blocked");
  return {
    done,
    started,
    waiting,
    todo: children.length - done - started - count("cancelled"),
  };
}

/** Find the epic of the selected issue or a pull request's linked issue. */
export function epicForSelection(
  workId: string,
  row: ViewerRowUpdate | undefined,
  epics: readonly Epic[],
): Epic | undefined {
  const own = epics.find((epic) => epic.own?.workId === workId);
  if (own) return own;
  if (row) {
    for (const issue of collectIssues([row]).issues.values()) {
      const explicit = epics.find(({ id }) => id === epicOf(issue));
      if (explicit) return explicit;
    }
  }
  const linked = row?.linkedIssues?.map(issueIdentity) ?? [];
  const child = epics.find(({ children }) =>
    children.some(
      ({ issue }) => issue.workId === workId || linked.includes(issue.id),
    ),
  );
  if (child) return child;
  if (!row?.epicId) return undefined;
  const named = epics.filter(
    ({ key, repoId }) =>
      key === issueLabel(row.epicId ?? "") && repoId === row.repoId,
  );
  return named.length === 1 ? named[0] : undefined;
}

/** The epic that a record is part of, itself or by an issue it is for. */
export function epicOfRow(
  row: ViewerRowUpdate,
  rows: Iterable<ViewerRowUpdate>,
): Named | undefined {
  const { issues } = collectIssues(rows);
  for (const issue of collectIssues([row]).issues.values()) {
    const id = epicOf(issue);
    const named = id && identityOf(id, issue, issues);
    if (named) return named;
  }
  // A row may name its epic and say nothing else of its issue.
  return row.epicId ? unseen(row.epicId) : undefined;
}

export interface EpicMatch {
  readonly epic: Epic;
  /** The child whose ID was asked for, unless the epic itself has that ID. */
  readonly child?: EpicIssue;
}

/** The epics that a text finds: by name, ID or repository, or by the whole ID
 * of an issue in them. The one with just that ID stands first. */
export function findEpics(epics: readonly Epic[], text: string): EpicMatch[] {
  const parts = text.toLowerCase().split(/\s+/).filter(Boolean);
  const id = issueLabel(text.trim()).toLowerCase();
  const exact: EpicMatch[] = [];
  const matches: EpicMatch[] = [];
  const holding: EpicMatch[] = [];
  for (const epic of epics) {
    const about = `${epic.key} ${epic.name} ${epic.repoId ?? ""}`.toLowerCase();
    if (epic.key.toLowerCase() === id) {
      exact.push({ epic });
      continue;
    }
    const child = epic.children.find(
      ({ issue }) => issueLabel(issue.issueKey).toLowerCase() === id,
    )?.issue;
    const match = child ? { epic, child } : { epic };
    if (parts.every((part) => about.includes(part))) matches.push(match);
    else if (child) holding.push(match);
  }
  return [...exact, ...matches, ...holding];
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
