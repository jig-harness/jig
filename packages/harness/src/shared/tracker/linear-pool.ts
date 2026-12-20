/**
 * The Linear adapter's pool queries, filters and assignment reads: what a
 * pool reads of each issue, the filter a candidate pool reads with, every
 * open issue of the team, the issues
 * assigned to one user in the given states, who made an issue's current
 * assignment, from the issue's history, and whether that assigner may start
 * work. `assignerReads` answers the last two in parts for a reader that keeps
 * them: the standing is carried by the history read that named the person, or
 * read with one `TrackerTeamMember` query. The claim's reads and write live in
 * `linear-claim.ts`. `linear.ts` hands in its pool query and parser, so the
 * assignment reads return the pool form the candidate pools do.
 *
 * A Linear user is named by email or display name, compared without regard
 * to case. An assigner is trusted when it is a non-guest member of the team.
 */

import { isRecord } from "../../../../../plugin/shared/guards.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";
import {
  readSignal,
  refuseStopped,
} from "../../../../../plugin/shared/tracker/facets/bounds.ts";
import { LinearApiError } from "./linear-transport.ts";
import type { LinearTransport } from "./linear.ts";
import { claimOperations } from "./linear-claim.ts";
import {
  ACTOR,
  stateChangeOperations,
  teamMember,
} from "./linear-state-change.ts";
import {
  type Assigner,
  type CanonicalState,
  CLOSED_STATE_TYPES,
  type DispatchSource,
  type IssueFact,
  type PoolQuery,
  type StateNames,
  TrackerRequestError,
} from "../../../../../plugin/shared/tracker/port.ts";
import { AssignerUnknown } from "./assigner-unknown.ts";
import type { CorePoolIssue, CoreTracker } from "./facets/tracker.ts";
import { readEstimate, type WithEstimate } from "./linear-facets.ts";
import {
  labelNames,
  labelPage,
  optStr,
  optTimestamp,
  priorityOf,
  record,
  ShapeError,
  str,
  timestamp,
} from "./linear-shapes.ts";

/** An issue's assignment that cannot be traced to the user who made it. */
class AssignmentError extends Error {}

/**
 * What a pool reads of each issue, shared with the hub's copy of a queue
 * (`shared/linear-queue-selection.ts`).
 */
export { poolFields } from "../../../../../plugin/shared/linear-queue-selection.ts";
import { poolFields } from "../../../../../plugin/shared/linear-queue-selection.ts";

/** The pool reads: a filtered list, an issue's open children, and one issue. */
export function poolQueries(extra = "") {
  const fields = poolFields(extra);
  return {
    pool: `
query TrackerPool($filter: IssueFilter!, $after: String) {
  issues(first: 100, after: $after, filter: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes { ${fields} }
  }
}`,
    openChildren: `
query TrackerOpenChildren($id: String!, $filter: IssueFilter!, $after: String) {
  issue(id: $id) {
    children(first: 100, after: $after, filter: $filter) {
      pageInfo { hasNextPage endCursor }
      nodes { ${fields} }
    }
  }
}`,
    poolIssue: `
query TrackerPoolIssue($id: String!) { issue(id: $id) { ${fields} } }`,
  };
}

/** Walk a Linear fact node's parent chain up to `maxDepth`, failing closed on malformed or deeper chains. */
export function parseFactAncestors(
  identifier: string,
  firstParent: unknown,
  maxDepth: number,
): IssueFact["ancestors"] {
  const ancestors: IssueFact["ancestors"] = [];
  let p: unknown = firstParent;
  while (p !== null && p !== undefined) {
    // A parent that is present but unreadable fails the read: ending the walk
    // here would return a truncated chain as complete and lose the epic.
    if (!isRecord(p) || typeof p.identifier !== "string")
      throw new ShapeError(
        `issue ${identifier}: an ancestor node is malformed (no identifier)`,
      );
    ancestors.push({
      id: p.identifier,
      labels: labelNames(
        p.labels,
        `issue ${identifier} ancestor ${p.identifier}`,
      ),
    });
    p = p.parent;
  }
  // One ancestor past maxDepth is read only to detect a chain longer than the
  // attribution walk can see.
  if (ancestors.length > maxDepth)
    throw new ShapeError(
      `issue ${identifier}: more than ${maxDepth} ancestors, so its epic may lie beyond the read`,
    );
  return ancestors;
}

/**
 * Derive the immutable terminal transition timestamp for a Linear issue node
 * (`completedAt` for completed states, `canceledAt` for canceled/duplicate
 * states, `null` while open or when Linear omitted the field).
 */
export function linearTerminalAt(
  node: Record<string, unknown>,
  stateType: string,
  where: string,
  completedAt?: string | null,
): string | null {
  const completed =
    completedAt !== undefined
      ? completedAt
      : node.completedAt === undefined
        ? null
        : optTimestamp(node.completedAt, `${where}.completedAt`);
  const canceled =
    node.canceledAt === undefined
      ? null
      : optTimestamp(node.canceledAt, `${where}.canceledAt`);
  if (stateType === "completed") return completed;
  if (stateType === "canceled" || stateType === "duplicate") return canceled;
  return null;
}

/** Parse one pool node; a truncated label page is recorded, not fatal. */
export function parsePoolIssue(raw: unknown): WithEstimate<CorePoolIssue> {
  const n = record(raw, "pool issue");
  const where = `pool issue ${typeof n.identifier === "string" ? n.identifier : "?"}`;
  const labels = labelPage(n.labels, where);
  const children = record(n.children, `${where}.children`);
  if (
    !Array.isArray(children.nodes) ||
    !isRecord(children.pageInfo) ||
    typeof children.pageInfo.hasNextPage !== "boolean"
  )
    throw new ShapeError(`${where}.children: unreadable`);
  // This is a fresh tracker read, so missing child-presence data is not a
  // compatible legacy row: accepting it could turn a closed-child epic into
  // a leaf and let a pickup claim it.
  const allChildren = record(n.allChildren, `${where}.allChildren`).nodes;
  if (!Array.isArray(allChildren))
    throw new ShapeError(`${where}.allChildren: unreadable`);
  const state = record(n.state, `${where}.state`);
  const stateType = str(state.type, `${where}.state.type`);
  const terminalAt = linearTerminalAt(n, stateType, where);
  const assignee =
    n.assignee === null ? null : record(n.assignee, `${where}.assignee`);
  return {
    identifier: str(n.identifier, `${where}.identifier`),
    title: str(n.title, `${where}.title`),
    url: optStr(n.url, `${where}.url`),
    priority: priorityOf(n.priority, where),
    ...readEstimate(n, where),
    createdAt: timestamp(n.createdAt, `${where}.createdAt`),
    ...(typeof n.updatedAt === "string" ? { updatedAt: n.updatedAt } : {}),
    ...(terminalAt === null ? {} : { terminalAt }),
    state: {
      id: str(state.id, `${where}.state.id`),
      name: str(state.name, `${where}.state.name`),
      type: stateType,
    },
    assignee:
      assignee === null
        ? null
        : {
            id: str(assignee.id, `${where}.assignee.id`),
            name: str(assignee.name, `${where}.assignee.name`),
          },
    labels: labels.names,
    ...(allChildren.length > 0 ? { hasChildren: true } : {}),
    hasOpenChildren: children.nodes.length > 0 || children.pageInfo.hasNextPage,
    truncated: labels.truncated ? ["labels"] : [],
  };
}

/** The filter of an issue that is not finished. */
export const OPEN = { state: { type: { nin: [...CLOSED_STATE_TYPES] } } };

/**
 * Linear's issue filter for a pool. Each label clause is its own `and` entry:
 * two `labels` keys in one object would leave only the last. "Carries none"
 * is `every` + `nin`; `some` + `nin` would match any issue with one label
 * outside the list, which is nearly all of them.
 */
export function poolFilter(
  team: string,
  query: PoolQuery,
): Record<string, unknown> {
  if (
    query.withSomeOf.length === 0 ||
    query.withSomeOf.some((l) => l.length === 0)
  )
    throw new TrackerRequestError(
      "invalid",
      "a pool query needs at least one non-empty label list; an empty one would read every open issue",
    );
  return {
    and: [
      { team: { key: { eq: team } } },
      OPEN,
      ...query.withSomeOf.map((l) => ({ labels: { name: { in: l } } })),
      ...(query.withNoneOf === undefined || query.withNoneOf.length === 0
        ? []
        : [{ labels: { every: { name: { nin: query.withNoneOf } } } }]),
    ],
  };
}

/** Match ready-pool label names with the same case folding as dispatch. */
function readyLabelClauses(query?: PoolQuery): Record<string, unknown>[] {
  const include = (query?.withSomeOf ?? []).map((labels) => ({
    labels: {
      some: { or: labels.map((name) => ({ name: { eqIgnoreCase: name } })) },
    },
  }));
  const exclude = (query?.withNoneOf ?? []).map((name) => ({
    labels: { every: { name: { neqIgnoreCase: name } } },
  }));
  return [...include, ...exclude];
}

const READY_COUNT = `
query TrackerUnassignedCount($filter: IssueFilter!, $after: String) {
  issues(first: 250, after: $after, filter: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes { id }
  }
}`;

type Pager = (
  transport: LinearTransport,
  query: string,
  variables: Record<string, unknown>,
  pick: (data: Record<string, unknown>) => unknown,
  where: string,
  signal?: AbortSignal,
) => Promise<unknown[]>;

export interface AssignedOptions {
  team: string;
  states: StateNames;
  transport: LinearTransport;
  pageAll: Pager;
  poolQuery: string;
  parsePool: (raw: unknown) => CorePoolIssue;
}

const USER = "id email displayName name";

const HISTORY_QUERY = `
query TrackerAssignmentHistory($id: String!, $team: String!, $after: String) {
  issue(id: $id) {
    assignee { ${USER} }
    history(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id createdAt
        toAssignee { ${USER} }
        actor { ${ACTOR} }
      }
    }
  }
}`;

function field(v: unknown, where: string): Record<string, unknown> {
  if (!isRecord(v)) throw new AssignmentError(`${where}: expected an object`);
  return v;
}

/** Whether `user` is the one `name` names: its id, email or display name. */
function names(user: unknown, name: string): boolean {
  if (!isRecord(user)) return false;
  const wanted = name.toLowerCase();
  return ["id", "email", "displayName", "name"].some(
    (k) => typeof user[k] === "string" && user[k].toLowerCase() === wanted,
  );
}

/**
 * Whether `user` answers if it is the one `name` names: it matches, or every
 * field `names` compares was read. A partial user that matches nothing is an
 * unreadable read, not a negative answer.
 */
function answers(user: unknown, name: string): boolean {
  return (
    names(user, name) ||
    (isRecord(user) &&
      ["id", "email", "displayName", "name"].every(
        (k) => typeof user[k] === "string",
      ) &&
      user.id !== "")
  );
}

function assigner(actor: unknown, key: string, team: string): Assigner {
  if (actor === null)
    throw new AssignerUnknown(
      `issue ${key}: its assignment was made by no user (an integration or an automation)`,
    );
  if (!isRecord(actor) || typeof actor.id !== "string")
    throw new AssignmentError(`issue ${key}: its assigner cannot be read`);
  field(actor.teams, `issue ${key} assigner.teams`);
  return teamMember(actor as Record<string, unknown> & { id: string }, team);
}

/**
 * The actor of the newest history entry that assigned `key` to `assignee`
 * (default: its current assignee), `null` when no user made it. Every gap
 * throws, a definite absence as `AssignerUnknown`.
 */
async function latestAssigner(
  opts: Pick<AssignedOptions, "team" | "transport" | "pageAll">,
  key: string,
  assignee: string | undefined,
  signal?: AbortSignal,
): Promise<unknown> {
  let current: unknown = null;
  const nodes = await opts.pageAll(
    opts.transport,
    HISTORY_QUERY,
    { id: key, team: opts.team },
    (d) => {
      const issue = field(d.issue, `issue ${key}`);
      current = issue.assignee;
      return issue.history;
    },
    `history of ${key}`,
    signal,
  );
  if (current === null)
    throw new AssignerUnknown(`issue ${key} is assigned to nobody`);
  const user = field(current, `issue ${key} assignee`);
  const who = assignee ?? user.id;
  if (typeof who !== "string" || who === "" || !answers(user, who))
    throw new AssignmentError(
      `issue ${key}: its current assignee cannot be read`,
    );
  if (!names(user, who))
    throw new AssignerUnknown(`issue ${key} is no longer assigned to ${who}`);
  const latest = nodes
    .map((n, i) => {
      const node = field(n, `history of ${key}[${i}]`);
      if (node.toAssignee !== null && !answers(node.toAssignee, who))
        throw new AssignmentError(
          `history of ${key}[${i}]: its assignment target cannot be read`,
        );
      return node;
    })
    .filter((n) => names(n.toAssignee, who))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .at(-1);
  if (latest === undefined)
    throw new AssignerUnknown(
      `issue ${key}: its history holds no assignment of ${who}; Linear omits property changes made in an issue's first three minutes, so once the issue is older than that, unassign it and assign it again to start a pickup`,
    );
  return latest.actor;
}

const MEMBER_QUERY = `
query TrackerTeamMember($id: String!, $team: String!) {
  user(id: $id) { ${ACTOR} }
}`;

/**
 * How long a person's standing, as an assignment's history read carried
 * it, answers `writeAccess` without a read of its own: the read that just
 * named them as the assigner.
 */
const CARRIED_MS = 60_000;

/**
 * `assignedBy` in two parts, for a reader that keeps the assignment by the
 * item's update time (`DispatchSource.assignmentActor`) and each person's
 * standing for a while (`writeAccess`). The standing keeps its meaning: a
 * non-guest member of the team. The history read carries it, so the
 * `writeAccess` that follows it sends nothing; a later one reads the person
 * alone (`TrackerTeamMember`).
 */
export function assignerReads(
  opts: Pick<AssignedOptions, "team" | "transport" | "pageAll">,
): Required<Pick<DispatchSource, "assignmentActor" | "writeAccess">> {
  const carried = new Map<string, { at: number; trusted: boolean }>();
  return {
    async assignmentActor(key, assignee, options) {
      const signal = readSignal(options);
      refuseStopped(signal);
      const actor = assigner(
        await latestAssigner(opts, key, assignee, signal),
        key,
        opts.team,
      );
      carried.set(actor.id, { at: currentMs(), trusted: actor.trusted });
      return { id: actor.id, name: actor.name };
    },
    async writeAccess(person, options) {
      const signal = readSignal(options);
      refuseStopped(signal);
      const held = carried.get(person);
      carried.delete(person);
      const now = currentMs();
      if (held !== undefined && held.at <= now && now - held.at < CARRIED_MS)
        return held.trusted;
      let data: unknown;
      try {
        data = await opts.transport(
          MEMBER_QUERY,
          { id: person, team: opts.team },
          signal,
        );
      } catch (err) {
        // Linear answers `not-found` for an entity that does not exist or is
        // not visible to this credential: either way the standing cannot be
        // confirmed, so the answer is the fail-closed one.
        if (err instanceof LinearApiError && err.notFound) return false;
        throw err;
      }
      const answer = field(data, "data");
      // A `null` user is the same "does not exist or is not visible" answer
      // as the `not-found` error above.
      if (answer.user === null) return false;
      const user = field(answer.user, `user ${person}`);
      if (typeof user.id !== "string")
        throw new AssignmentError(`user ${person}: its id cannot be read`);
      field(user.teams, `user ${person}.teams`);
      return teamMember(
        user as Record<string, unknown> & { id: string },
        opts.team,
      ).trusted;
    },
  };
}

export function assignedOperations(
  opts: AssignedOptions,
): Pick<
  CoreTracker,
  | "assignedIssues"
  | "unassignedIssues"
  | "unassignedCount"
  | "assignedBy"
  | "stateChangedBy"
  | "viewer"
  | "assignees"
  | "assign"
  | "assignUnassigned"
  | "deleteComment"
  | "user"
  | "openPopulation"
> {
  const { team, states, transport, pageAll } = opts;
  /** This team's issues in `wanted`, narrowed by `who`. */
  function stateFilter(
    who: Record<string, unknown>,
    wanted: ReadonlyArray<CanonicalState>,
    where: string,
  ) {
    if (wanted.length === 0)
      throw new TrackerRequestError(
        "invalid",
        `${where}: a query of issues by state needs at least one state`,
      );
    return {
      and: [
        { team: { key: { eq: team } } },
        who,
        {
          state: {
            name: {
              in: wanted
                .map((s) => states[s])
                .filter((n): n is string => n !== null),
            },
          },
        },
      ],
    };
  }
  async function inStates(
    who: Record<string, unknown>,
    wanted: ReadonlyArray<CanonicalState>,
    where: string,
    signal?: AbortSignal,
  ) {
    const nodes = await pageAll(
      transport,
      opts.poolQuery,
      { filter: stateFilter(who, wanted, where) },
      (d) => d.issues,
      where,
      signal,
    );
    return nodes.map(opts.parsePool);
  }
  const unassignedOpen = [{ assignee: { null: true } }, OPEN];
  const unassignedWhere = `unassigned issues of ${team}`;
  return {
    ...claimOperations(transport, pageAll),
    ...stateChangeOperations({ team, transport, pageAll }),
    async openPopulation(signal) {
      const filter = { and: [{ team: { key: { eq: team } } }, OPEN] };
      const nodes = await pageAll(
        transport,
        opts.poolQuery,
        { filter },
        (d) => d.issues,
        `open issues of ${team}`,
        signal,
      );
      return nodes.map(opts.parsePool);
    },
    assignedIssues: (identity, wanted, signal) =>
      inStates(
        {
          assignee: {
            or: [
              { email: { eqIgnoreCase: identity } },
              { displayName: { eqIgnoreCase: identity } },
            ],
          },
        },
        wanted,
        `issues assigned to ${identity}`,
        signal,
      ),
    unassignedIssues: (wanted, signal, query) =>
      inStates(
        { and: [...unassignedOpen, ...readyLabelClauses(query)] },
        wanted,
        unassignedWhere,
        signal,
      ),
    async unassignedCount(wanted, signal) {
      const filter = stateFilter(
        { and: unassignedOpen },
        wanted,
        unassignedWhere,
      );
      const ids = await pageAll(
        transport,
        READY_COUNT,
        { filter },
        (d) => d.issues,
        unassignedWhere,
        signal,
      );
      return ids.length;
    },

    assignedBy: async (key, assignee, signal) =>
      assigner(await latestAssigner(opts, key, assignee, signal), key, team),
  };
}
