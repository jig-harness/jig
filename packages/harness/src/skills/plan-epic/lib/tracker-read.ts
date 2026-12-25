/**
 * The tracker side of /jig:plan-epic: reading an epic into a snapshot, and
 * the list of open epics a sweep ranks. Every read is a call of the tracker
 * port (`shared/tracker/port.ts`), which gives it the adapter's
 * own transport, budget and failure classes; this module adds no request of
 * its own.
 *
 * Fail closed on shape: a listing the port could not read to its end throws
 * from the port, a pool read that reports a truncated nested list throws
 * here, and a child a listing names but a read does not return throws. A plan
 * computed over a partial relation set would silently drop blockers, which
 * is what this skill exists to wire.
 */

import { byCode } from "./order.ts";
import { currentMs, isoFromMs } from "../../../../../../plugin/shared/time.ts";
import type { TrackerLabels } from "../../../../../../plugin/shared/tracker-labels.ts";
import type {
  IssueRelation,
  PoolIssue,
  Tracker,
} from "../../../../../../plugin/shared/tracker/port.ts";
import {
  type Child,
  type IssueRef,
  isTerminal,
  type OpsCheck,
  type Relation,
  type Snapshot,
  type SnapshotSettings,
  isOpsPending,
} from "./model.ts";
import type { PlanEpicScope } from "./settings.ts";
import type { StartEvidence } from "./start-evidence.ts";

/** The tracker operations the planner uses; a test supplies this much of a tracker. */
export type PlanTracker = Pick<
  Tracker,
  | "adapter"
  | "team"
  | "stateName"
  | "reach"
  | "getIssue"
  | "listChildren"
  | "poolIssue"
  | "poolIssues"
  | "epicOutlines"
  | "relatedIssues"
  | "listRelations"
  | "issueComments"
  | "listLabels"
  | "openIssues"
  | "relate"
  | "unrelate"
  | "transition"
  | "updateIssue"
  | "postComment"
  | "createIssue"
  | "searchIssues"
>;

/** Pool reads per request when the adapter reads several keys at once. */
const POOL_BATCH = 50;
/** Bounds the whole walk of one snapshot, not one request. */
const SNAPSHOT_FETCH_DEADLINE_MS = 5 * 60_000;

/** The tracker answered with something the planner cannot plan over. */
export class ShapeError extends Error {}

/** Adapters whose Markdown renders a Mermaid diagram. */
const MERMAID_ADAPTERS = new Set(["github", "linear"]);

/** The settings a snapshot carries, from the tracker's state names and the configured labels. */
export function snapshotSettings(
  tracker: Pick<PlanTracker, "adapter" | "stateName">,
  labels: Pick<TrackerLabels, "epic" | "hitl" | "manualOps">,
  executionPlanBlock: string,
): SnapshotSettings {
  const name = (
    state: "ops_pending" | "done" | "canceled" | "duplicate",
  ): string => tracker.stateName(state);
  return {
    epicLabel: labels.epic,
    hitlLabel: labels.hitl,
    manualOpsLabel: labels.manualOps,
    opsPendingState: name("ops_pending"),
    closeStates: {
      done: name("done"),
      canceled: name("canceled"),
      duplicate: name("duplicate"),
    },
    mermaid: MERMAID_ADAPTERS.has(tracker.adapter),
    executionPlanBlock,
  };
}

/** What a snapshot read needs besides the tracker. */
export interface ReadContext {
  settings: SnapshotSettings;
  /** The repository's ops check for one child waiting on an operator step; absent when none is configured. */
  checkOps?: (key: string) => Promise<OpsCheck>;
  /** The native issue types that read as epics (`issue_tracker.labels.epic_types`); none when unset. */
  epicTypes?: readonly string[];
  /** `plan_epic.scope`: how strictly moves are proposed; the defaults when absent. */
  scope?: PlanEpicScope;
  /** Whether a child has started beyond its state (a claim, a pull request); a move is refused when absent. */
  startEvidence?: StartEvidence;
  nowMs?: number;
}

function deadline(): () => void {
  const end = currentMs() + SNAPSHOT_FETCH_DEADLINE_MS;
  return () => {
    if (currentMs() > end)
      throw new ShapeError(
        `reading the epic took longer than ${SNAPSHOT_FETCH_DEADLINE_MS / 1000}s; refusing to keep walking an unbounded sequence`,
      );
  };
}

export function refOf(issue: PoolIssue): IssueRef {
  return {
    identifier: issue.identifier,
    title: issue.title,
    priority: issue.priority,
    state: { name: issue.state.name, type: issue.state.type },
    labels: issue.labels,
  };
}

/** Pool reads for `keys`: in batches where the adapter reads several at once, else one by one. */
async function poolRead(
  tracker: Pick<PlanTracker, "poolIssue" | "poolIssues">,
  keys: readonly string[],
  tick: () => void,
): Promise<Map<string, PoolIssue | null>> {
  const out = new Map<string, PoolIssue | null>();
  if (tracker.poolIssues !== undefined) {
    for (let i = 0; i < keys.length; i += POOL_BATCH) {
      tick();
      const answer = await tracker.poolIssues(keys.slice(i, i + POOL_BATCH));
      for (const key of keys.slice(i, i + POOL_BATCH))
        out.set(key, answer.get(key) ?? null);
    }
    return out;
  }
  for (const key of keys) {
    tick();
    out.set(key, await tracker.poolIssue(key));
  }
  return out;
}

export function complete(issue: PoolIssue): PoolIssue {
  if (issue.truncated.length > 0)
    throw new ShapeError(
      `${issue.identifier}: the read could not take ${issue.truncated.join(", ")} in full; refusing to plan over a truncated read`,
    );
  return issue;
}

/** One relation of the port, as the model holds it: from the holder's side (`blocks`) or the other's (`inverse`). */
function sorted(
  rels: IssueRelation[],
  other: (key: string) => IssueRef,
): { relations: Relation[]; inverseRelations: Relation[] } {
  const relations: Relation[] = [];
  const inverseRelations: Relation[] = [];
  for (const r of rels) {
    if (r.type === "blocks" || r.type === "duplicate" || r.type === "related")
      relations.push({ type: r.type, other: other(r.issue) });
    else if (r.type === "blocked_by")
      inverseRelations.push({ type: "blocks", other: other(r.issue) });
    else inverseRelations.push({ type: "duplicate", other: other(r.issue) });
  }
  return { relations, inverseRelations };
}

/** The children a listing names, each read in pool form; a child that cannot be read, or whose read is partial, throws. */
async function readChildren(
  tracker: PlanTracker,
  epic: { identifier: string },
  tick: () => void,
): Promise<Map<string, PoolIssue>> {
  tick();
  const listed = await tracker.listChildren(epic.identifier);
  const keys = listed.map((c) => c.identifier);
  if (new Set(keys).size !== keys.length)
    throw new ShapeError(`a child of ${epic.identifier} is listed twice`);
  const pool = await poolRead(tracker, keys, tick);
  const childIssues = new Map<string, PoolIssue>();
  for (const key of keys) {
    const issue = pool.get(key);
    if (issue === null || issue === undefined)
      throw new ShapeError(
        `${key} is listed as a child of ${epic.identifier} but could not be read`,
      );
    childIssues.set(key, complete(issue));
  }
  return childIssues;
}

/** An issue outside the epic that the tracker does not return. */
export function unreadable(key: string): IssueRef {
  return {
    identifier: key,
    title: "(not readable)",
    priority: 0,
    state: { name: "unknown", type: "unknown" },
    labels: [],
  };
}

/** The refs of the issues the children's relations name outside the epic; one that cannot be read is an `unknown` open placeholder. */
async function readOutsideRefs(
  tracker: PlanTracker,
  relationsOf: Map<string, IssueRelation[]>,
  known: (key: string) => boolean,
  tick: () => void,
): Promise<Map<string, IssueRef>> {
  const outside = [
    ...new Set(
      [...relationsOf.values()]
        .flat()
        .map((r) => r.issue)
        .filter((k) => !known(k)),
    ),
  ].sort(byCode);
  const outsideRefs = new Map<string, IssueRef>();
  for (const [key, issue] of await poolRead(tracker, outside, tick))
    outsideRefs.set(
      key,
      issue === null ? unreadable(key) : refOf(complete(issue)),
    );
  return outsideRefs;
}

/** The model of one child from its pool read and its relations. */
function childOf(
  issue: PoolIssue,
  rels: IssueRelation[],
  other: (key: string) => IssueRef,
): Child {
  return {
    identifier: issue.identifier,
    title: issue.title,
    url: issue.url,
    priority: issue.priority,
    state: { name: issue.state.name, type: issue.state.type },
    assignee: issue.assignee?.name ?? null,
    labels: issue.labels,
    size: issue.size,
    ...sorted(rels, other),
    childCount: (issue.hasChildren ?? issue.hasOpenChildren) ? 1 : 0,
  };
}

/** The ops check's answer for each child waiting on an operator step. */
export async function readOpsChecks(
  snap: Snapshot,
  ctx: ReadContext,
  tick: () => void,
): Promise<void> {
  for (const c of snap.children) {
    if (isTerminal(c.state) || !isOpsPending(snap, c.state)) continue;
    tick();
    snap.opsChecks[c.identifier] = ctx.checkOps
      ? await ctx.checkOps(c.identifier)
      : {
          status: "unchecked",
          reason: "no plan_epic.ops_check_command is configured",
        };
  }
}

/**
 * The epic, every child and each child's relations in both directions,
 * outside the epic too. One snapshot per run: the changeset, the lint and the
 * rendered section are computed from it.
 */
export async function fetchSnapshot(
  tracker: PlanTracker,
  epicKey: string,
  ctx: ReadContext,
): Promise<Snapshot> {
  const tick = deadline();
  const epic = await tracker.getIssue(epicKey);
  if (epic === null) throw new ShapeError(`${epicKey}: no such issue`);
  const childIssues = await readChildren(tracker, epic, tick);
  const relationsOf = new Map<string, IssueRelation[]>();
  for (const key of childIssues.keys()) {
    tick();
    relationsOf.set(key, await tracker.listRelations(key));
  }
  const outsideRefs = await readOutsideRefs(
    tracker,
    relationsOf,
    (k) => childIssues.has(k) || k === epic.identifier,
    tick,
  );
  const snap = snapshotOf(
    tracker,
    { ...epic, description: epic.description ?? "" },
    { childIssues, relationsOf, outsideRefs },
    ctx,
  );
  await readOpsChecks(snap, ctx, tick);
  return snap;
}

/** The snapshot of one epic from what was read of it; its ops checks are still to read. */
export function snapshotOf(
  tracker: Pick<PlanTracker, "adapter" | "team">,
  epic: Snapshot["epic"] & { type: string | null },
  read: {
    childIssues: ReadonlyMap<string, PoolIssue>;
    relationsOf: ReadonlyMap<string, IssueRelation[]>;
    /** Every issue the relations name that is neither the epic nor its child. */
    outsideRefs: ReadonlyMap<string, IssueRef>;
  },
  ctx: ReadContext,
): Snapshot {
  const { childIssues, relationsOf, outsideRefs } = read;
  const other = (key: string): IssueRef => {
    const child = childIssues.get(key);
    if (child !== undefined) return refOf(child);
    const outside = outsideRefs.get(key);
    if (outside !== undefined && key !== epic.identifier) return outside;
    return {
      identifier: key,
      title: "(the epic)",
      priority: epic.priority,
      state: { name: epic.state.name, type: epic.state.type },
      labels: epic.labels,
    };
  };
  const children = [...childIssues.values()]
    .map((issue) =>
      childOf(issue, relationsOf.get(issue.identifier) ?? [], other),
    )
    .sort((a, b) => a.identifier.localeCompare(b.identifier));
  return {
    version: 1,
    fetchedAt: isoFromMs(ctx.nowMs ?? currentMs()),
    tracker: { adapter: tracker.adapter, team: tracker.team },
    settings: ctx.settings,
    epic: {
      identifier: epic.identifier,
      title: epic.title,
      url: epic.url,
      priority: epic.priority,
      description: epic.description,
      state: { name: epic.state.name, type: epic.state.type },
      labels: epic.labels,
      type: epic.type,
    },
    children,
    opsChecks: {},
  };
}

/**
 * Every open epic of the tracker's scope by key, from the port's read
 * of open issues by the epic label. Fails closed the way `fetchSnapshot`
 * does: a tracker that does not answer for its scope, a listing with a
 * truncated issue or a repeated one, and an empty answer for an epic label
 * the tracker does not have all refuse rather than rank a partial or empty
 * population as clean.
 */
export async function listOpenEpics(
  tracker: PlanTracker,
  settings: SnapshotSettings,
  epicTypes: readonly string[] = [],
): Promise<PoolIssue[]> {
  await tracker.reach();
  const open = await tracker.openIssues({
    withSomeOf: [[settings.epicLabel]],
  });
  const epics: PoolIssue[] = [];
  const seen = new Set<string>();
  for (const issue of open) {
    if (issue.truncated.length > 0)
      throw new ShapeError(
        `${issue.identifier}: the listing could not take ${issue.truncated.join(", ")} in full`,
      );
    if (seen.has(issue.identifier))
      throw new ShapeError(`epic ${issue.identifier} is listed twice`);
    seen.add(issue.identifier);
    if (issue.isEpic && !isTerminal(issue.state)) epics.push(issue);
  }
  if (epics.length === 0 && epicTypes.length === 0) {
    const labels = await tracker.listLabels();
    if (!labels.some((l) => l.name === settings.epicLabel))
      throw new ShapeError(
        `the label '${settings.epicLabel}' does not exist in ${tracker.team}; refusing to report no open epics for a label nothing carries`,
      );
  }
  return epics.sort((a, b) => a.identifier.localeCompare(b.identifier));
}
