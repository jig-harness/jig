/**
 * Shared types for /jig:plan-epic. Three layers, each owned by one side:
 *
 * - {@link Snapshot}: what the tracker says right now (`tracker-read.ts`,
 *   mechanical).
 * - {@link Plan}: what the planner decided (`plan.json`, judgment; schema in
 *   references/plan-schema.md).
 * - {@link Changeset}: the difference between the two, split into rows that
 *   apply on their own and rows that need the one human approval act.
 *
 * Issue keys are the keys of any tracker (`ENG-12`, `#12`); states are the
 * tracker port's categories, never a tracker's own state names.
 */

import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import { CLOSED_STATE_TYPES } from "../../../../../../plugin/shared/tracker/port.ts";
import { ANY_KEY_SOURCE } from "../../../../../../plugin/shared/tracker/keys.ts";

export interface StateRef {
  name: string;
  /** The port's category: triage | backlog | unstarted | started | completed | canceled | duplicate. */
  type: string;
}

/** An issue on the far side of a relation: a child or an issue outside the epic. */
export interface IssueRef {
  identifier: string;
  title: string;
  priority: number;
  state: StateRef;
  labels: string[];
}

export interface Relation {
  /** The relation as seen from the child that holds it. */
  type: "blocks" | "duplicate" | "related";
  other: IssueRef;
}

export interface Child {
  identifier: string;
  title: string;
  url: string | null;
  priority: number;
  state: StateRef;
  assignee: string | null;
  labels: string[];
  /** The size facet's value (`xs` … `xl`); `null` for none. */
  size: string | null;
  /** Relations where THIS issue is the source (`this blocks other`, `this duplicates other`). */
  relations: Relation[];
  /** Relations where THIS issue is the target (`other blocks this`). */
  inverseRelations: Relation[];
  /** Whether this child has sub-issues of its own (a nested epic or grouping). */
  childCount: number;
}

/** What a repository's `plan_epic.ops_check_command` answered for one child. */
export type OpsCheck =
  | { status: "complete"; evidence: string }
  | { status: "incomplete"; evidence: string | null }
  | { status: "unchecked"; reason: string };

/** Everything the offline commands need that the tracker's configuration supplies. */
export interface SnapshotSettings {
  /** `issue_tracker.labels.epic`. */
  epicLabel: string;
  /** `issue_tracker.labels.hitl`: the human-in-the-loop flag; `<hitl>:<stakeholder>` facets count too. */
  hitlLabel: string;
  /** `issue_tracker.labels.manual_ops`. */
  manualOpsLabel: string;
  /** The tracker's name for the canonical `ops_pending` state; `null` when it has none. */
  opsPendingState: string | null;
  /** The tracker's names for the states a closure lands in. */
  closeStates: Record<"done" | "canceled" | "duplicate", string>;
  /** Whether the tracker renders a Mermaid diagram (GitHub and Linear do, Jira does not). */
  mermaid: boolean;
  /** `do_item.execution_plan_block`: the fenced block's name. */
  executionPlanBlock: string;
}

export interface Snapshot {
  version: 1;
  fetchedAt: string;
  tracker: { adapter: string; team: string };
  settings: SnapshotSettings;
  epic: {
    identifier: string;
    title: string;
    url: string | null;
    priority: number;
    description: string;
    state: StateRef;
    labels: string[];
    /** The epic's type facet; absent in a snapshot read before the planner kept it. */
    type?: string | null;
  };
  children: Child[];
  /** The ops check's answer for each child waiting on an operator step, by key. */
  opsChecks: Record<string, OpsCheck>;
}

export type EdgeKind = "dependency" | "conflict";
export type ConflictSurfaceKind =
  | "repository-files"
  | "operator-state"
  | "shared-data"
  | "external-system";

/** The pattern of one issue key of any tracker, anchored. */
export const ISSUE_IDENTIFIER_PATTERN = new RegExp(`^${ANY_KEY_SOURCE}$`);

/**
 * `initPlan`'s placeholder reason for a live relation it seeded but no
 * recorded judgment covered: an unreviewed edge, not a decided one.
 * `checkPlan` rejects it the same way it rejects a TODO intent or lane name,
 * so `propose`/`apply` can't silently publish it as though it were reviewed.
 */
export const UNREVIEWED_EDGE_REASON =
  "existing tracker relation: confirm, re-kind or drop";

/** `from` lands before `to`; only a `dependency` edge is wired as a native `blocks` relation, a `conflict` edge lives in the plan only. */
export interface PlanEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  reason: string;
  conflictSurfaceKinds?: ConflictSurfaceKind[];
  conflictFiles?: string[];
  /** Explicitly verified from the issue's labels when the predecessor is outside this snapshot. */
  manualOpsPredecessor?: true;
}

/** Whether `state` is the tracker's name for the canonical `ops_pending` state. */
export function isOpsPending(snap: Snapshot, state: StateRef): boolean {
  return (
    snap.settings.opsPendingState !== null &&
    state.name.trim().toLowerCase() ===
      snap.settings.opsPendingState.trim().toLowerCase()
  );
}

/** A repository-file conflict ends at merge even if its predecessor remains waiting on an operator. */
export function mergeOnlyEdge(edge: PlanEdge, snap: Snapshot): boolean {
  const predecessor = snap.children.find((c) => c.identifier === edge.from);
  return (
    edge.kind === "conflict" &&
    (predecessor?.labels.includes(snap.settings.manualOpsLabel) ??
      edge.manualOpsPredecessor === true) &&
    edge.conflictSurfaceKinds?.length === 1 &&
    edge.conflictSurfaceKinds[0] === "repository-files" &&
    (edge.conflictFiles?.length ?? 0) > 0
  );
}

/** An open child added since the last rendered plan, and whether a planning session has read it against its siblings. */
export interface PlacedChild {
  issue: string;
  assessed: boolean;
}

/** Why a child may leave the epic: its designed scope does not need it (`not-needed`), or a mechanical sign beside the judgment. */
export type MoveSign = "not-needed" | "priority-rule" | "outside-work";

/** Where a moved child goes: an open follow-up epic, a new one, or the backlog with no parent. */
export type MoveTarget =
  | { epic: string }
  | { newEpic: { title: string; type?: string } }
  | { backlog: true };

/** A not-started child the plan moves out of the epic, once a person approves. */
export interface PlanMove {
  issue: string;
  sign: MoveSign;
  reason: string;
  to: MoveTarget;
}

export interface Plan {
  epic: string;
  /** Set only to change the epic's own priority (an approval row). */
  epicPriority?: number;
  intent: string;
  /** Human explanation for a critical path with at least two children. */
  criticalPathRationale?: string;
  edges: PlanEdge[];
  lanes: Array<{ name: string; issues: string[] }>;
  closures: Array<{
    issue: string;
    as: "done" | "canceled" | "duplicate";
    duplicateOf?: string;
    reason: string;
  }>;
  priorityOverrides: Array<{ issue: string; priority: number; reason: string }>;
  batches: Array<{ issues: string[]; reason: string }>;
  notes: string[];
  /** Extra human checkpoints for children without the human-in-the-loop label. */
  gates?: Array<{ issue: string; gate: "human"; reason: string }>;
  /** Open children added since the last rendered plan; each is held as a human gate until assessed. */
  placed?: PlacedChild[];
  /** Not-started children the plan moves out of the epic; each is an approval row. */
  moves?: PlanMove[];
}

export type Severity = "error" | "warn" | "info";

export interface Finding {
  code: string;
  severity: Severity;
  issue?: string;
  message: string;
}

export type Op =
  | { op: "addBlocks"; from: string; to: string; reason: string }
  | { op: "removeRelation"; from: string; to: string; reason: string }
  | {
      op: "setPriority";
      issue: string;
      from: number;
      to: number;
      reason: string;
    }
  | {
      op: "close";
      issue: string;
      as: "done" | "canceled" | "duplicate";
      duplicateOf?: string;
      reason: string;
    }
  | {
      op: "move";
      issue: string;
      sign: MoveSign;
      reason: string;
      to: MoveTarget;
    }
  | {
      op: "renderPlan";
      markdown: string;
      reason: string;
      /** The hand-written section this render replaces, when there is one. */
      replaced?: string;
    };

/**
 * A changeset row. `key` identifies WHICH change this is (an operation and
 * its target) and is stable across content-only edits: it is what tests and
 * `formatChangeset` key lookups match on. It is deliberately NOT what an
 * approval binds to: {@link digest} hashes the full row (key + op), so a
 * `reason`, a replaced-section body, or any other field shown to the approver
 * also invalidates a stale approval when it drifts between propose and apply,
 * not only a changed target or priority value.
 */
export interface Row {
  key: string;
  needsApproval: boolean;
  op: Op;
}

export interface Changeset {
  epic: string;
  rows: Row[];
}

/** A state category of an issue that is finished one way or another. */
export function isTerminal(state: StateRef): boolean {
  return (CLOSED_STATE_TYPES as readonly string[]).includes(state.type);
}

/** A finished state whose work was not done: canceled, or closed as a duplicate. */
export function isAbandoned(state: StateRef): boolean {
  return state.type === "canceled" || state.type === "duplicate";
}

/**
 * Every issue key this snapshot has SOME live state for: every child, plus
 * every issue named as the `other` side of a child's own
 * `relations`/`inverseRelations` (which carries `other.state`, current as of
 * the fetch, even for an issue entirely outside the epic). A lookup keyed on
 * `Snapshot['children']` alone is blind to an outside-epic predecessor or
 * successor's terminal state. Children win when both would apply: this is a
 * merge, not a preference for the relation-carried copy, since two children
 * sharing a relation would otherwise depend on iteration order.
 */
export function knownIdentifierStates(snap: Snapshot): Map<string, StateRef> {
  const states = new Map<string, StateRef>();
  for (const c of snap.children) states.set(c.identifier, c.state);
  for (const c of snap.children)
    for (const r of [...c.relations, ...c.inverseRelations])
      if (!states.has(r.other.identifier))
        states.set(r.other.identifier, r.other.state);
  return states;
}

/**
 * The same merge as {@link knownIdentifierStates}, for labels: every child's
 * own labels, plus every relation's `other.labels` for an identifier outside
 * the epic. `manualOpsPredecessor: true` asserts a predecessor's manual-ops
 * label without checkPlan being able to verify it for an outside-epic
 * predecessor reachable only through `byId`; this closes that for any
 * predecessor that appears in SOME relation. A manual-ops predecessor with
 * no relation to any child at all (the normal case: the whole point of the
 * conflict-only edge shape is to stay unwired) is still unresolvable here.
 */
export function knownIdentifierLabels(snap: Snapshot): Map<string, string[]> {
  const labels = new Map<string, string[]>();
  for (const c of snap.children) labels.set(c.identifier, c.labels);
  for (const c of snap.children)
    for (const r of [...c.relations, ...c.inverseRelations])
      if (!labels.has(r.other.identifier))
        labels.set(r.other.identifier, r.other.labels);
  return labels;
}

/** Whether a child waits on a person: the human-in-the-loop label or one of its `<label>:<stakeholder>` facets. */
export function carriesHumanLabel(
  labels: readonly string[],
  hitlLabel: string,
): boolean {
  const flag = hitlLabel.trim().toLowerCase();
  return labels.some((l) => {
    const label = l.trim().toLowerCase();
    return label === flag || label.startsWith(`${flag}:`);
  });
}

export const PRIORITY_NAMES: Record<number, string> = {
  0: "None",
  1: "Urgent",
  2: "High",
  3: "Medium",
  4: "Low",
};

export { isRecord };
