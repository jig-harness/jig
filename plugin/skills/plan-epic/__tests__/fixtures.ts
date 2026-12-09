/**
 * Builders for the planner's unit tests: a snapshot of an epic with its
 * children, a plan, and a `blocks` relation wired on both ends. Keys are
 * neutral (`ENG-1`); a test of `#12` keys builds its own.
 */

import type {
  Child,
  IssueRef,
  OpsCheck,
  Plan,
  Snapshot,
  SnapshotSettings,
} from "../scripts/lib/model.ts";

export const SETTINGS: SnapshotSettings = {
  epicLabel: "epic",
  hitlLabel: "hitl",
  manualOpsLabel: "manual-ops",
  opsPendingState: "Ops Pending",
  closeStates: { done: "Done", canceled: "Canceled", duplicate: "Duplicate" },
  mermaid: true,
  executionPlanBlock: "execution-plan-v1",
};

const STATES = {
  Backlog: { name: "Backlog", type: "backlog" },
  Todo: { name: "Todo", type: "unstarted" },
  "In Progress": { name: "In Progress", type: "started" },
  "Ops Pending": { name: "Ops Pending", type: "started" },
  Done: { name: "Done", type: "completed" },
  Canceled: { name: "Canceled", type: "canceled" },
  Duplicate: { name: "Duplicate", type: "duplicate" },
} as const;

export const stateBy = (name: keyof typeof STATES) => STATES[name];

export function child(identifier: string, over: Partial<Child> = {}): Child {
  return {
    identifier,
    title: `Title ${identifier}`,
    url: `https://tracker.example/${identifier}`,
    priority: 3,
    state: stateBy("Todo"),
    assignee: null,
    labels: ["feature"],
    size: "small",
    relations: [],
    inverseRelations: [],
    childCount: 0,
    ...over,
  };
}

const refOf = (c: Child): IssueRef => ({
  identifier: c.identifier,
  title: c.title,
  priority: c.priority,
  state: { name: c.state.name, type: c.state.type },
  labels: c.labels,
});

/** Wire `from blocks to` on both ends of a snapshot's children. */
export function block(snap: Snapshot, from: string, to: string): void {
  const f = snap.children.find((c) => c.identifier === from);
  const t = snap.children.find((c) => c.identifier === to);
  if (f && t) {
    f.relations.push({ type: "blocks", other: refOf(t) });
    t.inverseRelations.push({ type: "blocks", other: refOf(f) });
  }
}

export function snapshot(
  children: Child[],
  over: Partial<Snapshot["epic"]> = {},
  extra: {
    opsChecks?: Record<string, OpsCheck>;
    settings?: Partial<SnapshotSettings>;
  } = {},
): Snapshot {
  return {
    version: 1,
    fetchedAt: "2026-09-26T00:00:00.000Z",
    tracker: { adapter: "linear", team: "ENG" },
    settings: { ...SETTINGS, ...extra.settings },
    epic: {
      identifier: "ENG-1",
      title: "Epic",
      url: "https://tracker.example/ENG-1",
      priority: 2,
      description: "## Outcome\n\nShip it.",
      state: { name: "Backlog", type: "backlog" },
      labels: ["epic"],
      ...over,
    },
    children,
    opsChecks: extra.opsChecks ?? {},
  };
}

export function plan(over: Partial<Plan> = {}): Plan {
  return {
    epic: "ENG-1",
    intent: "A before B",
    criticalPathRationale: "The dependency chain controls delivery.",
    edges: [],
    lanes: [],
    closures: [],
    priorityOverrides: [],
    batches: [],
    notes: [],
    ...over,
  };
}
