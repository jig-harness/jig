/**
 * The Linear adapter's reads for a served queue, each in as few requests as
 * Linear allows:
 *
 * - `poolIssues`: several issues by key in one paged request, by team key
 *   and number (Linear's `issue(id:)` takes one key per request). A key the
 *   list does not hold (an archived issue, one moved to another team) is
 *   read on its own, so a missing issue is never mistaken for one that
 *   does not exist.
 * - `queueIssues`: the issues assigned to a user, each with its relations
 *   (both directions, the other issue's state with each) and its parent
 *   (its pool form, description and own parent's key), in one paged request.
 * - `epicOutlines`: the description and child keys of several epics in one
 *   paged request; an epic with more children than a page holds is left out.
 * - `changedSince`: the tracker change probe, one request: how many of the
 *   issues assigned to the user, of the issues named, and of their children
 *   were updated after a time.
 * - `changeProbe`: the dispatcher's scope probe between ticks, one request
 *   over the same issues: the latest one updated after a time, and the
 *   latest comment on one of them updated after another, one record each
 *   (`first: 1`), since the probe only asks whether anything changed.
 */

import {
  inQueueOrder,
  NATIVE_EXTRA,
  QUEUE_PAGE,
  queueNodeFields,
} from "../../../../../plugin/shared/linear-queue-selection.ts";
import { demandOf } from "../../../../../plugin/shared/tracker/dispatch-source.ts";
import { batch as readBatches } from "../outbound/batch.ts";
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import type {
  CoreQueueIssue,
  CorePoolIssue,
  CoreTracker,
} from "./facets/tracker.ts";
import type { WithEstimate } from "./linear-facets.ts";
import { assignerReads, poolQueries, poolFields } from "./linear-pool.ts";
import {
  dispatchCredential,
  dispatchPersistent,
  LinearApiError,
} from "./linear-transport.ts";
import type { LinearTransport } from "./linear-transport.ts";
import { record, ShapeError, str } from "./linear-shapes.ts";
import {
  CLOSED_STATE_TYPES,
  OPEN_STATE_TYPES,
} from "../../../../../plugin/shared/tracker/port.ts";
import type {
  CanonicalState,
  Tracker,
  FacetReadOptions,
  ChangeAnswer,
  ChangeQuery,
  IssueRelation,
  QueueRelation,
  StateNames,
  DispatchRawIssue,
} from "../../../../../plugin/shared/tracker/port.ts";
import type { EpicOutline } from "../../../../../plugin/shared/tracker/epic-port.ts";
import {
  readSignal,
  refuseStopped,
} from "../../../../../plugin/shared/tracker/facets/bounds.ts";
import type {
  ScopeChange,
  ScopeChangeAnswer,
  ScopeChangeQuery,
} from "../../../../../plugin/shared/tracker/scope-probe.ts";

export type Pager = (
  transport: LinearTransport,
  query: string,
  variables: Record<string, unknown>,
  pick: (data: Record<string, unknown>) => unknown,
  where: string,
  signal?: AbortSignal,
) => Promise<unknown[]>;

export interface QueueOptions {
  team: string;
  states: StateNames;
  transport: LinearTransport;
  pageAll: Pager;
  /** The estimate field, where size is kept in it. */
  extra: string;
  parsePool: (raw: unknown) => WithEstimate<CorePoolIssue>;
  /** One relation node; `other` is the field holding the other issue. */
  parseRelation: (
    raw: unknown,
    where: string,
    other: "relatedIssue" | "issue",
  ) => IssueRelation[];
  /** One issue alone, for a key the batch did not hold. */
  poolIssue: (
    key: string,
    signal?: AbortSignal,
  ) => Promise<WithEstimate<CorePoolIssue> | null>;
}

const DEPENDENCY_QUERY = `
query TrackerDependencyState($id: String!) {
  issue(id: $id) { state { type } }
}`;

/** Read just the workflow category, using the same transport and bound as other issue reads. */
export function linearDependencyState(
  transport: LinearTransport,
): NonNullable<Tracker["dependencyState"]> {
  return async (key, signal) => {
    let data: unknown;
    try {
      data = await transport(DEPENDENCY_QUERY, { id: key }, signal);
    } catch (error) {
      if (error instanceof LinearApiError && error.notFound) return null;
      throw error;
    }
    const issue = record(data, "data").issue;
    if (issue === null) return null;
    const state = record(record(issue, "issue").state, "issue.state");
    if (CLOSED_STATE_TYPES.some((type) => type === state.type)) return "closed";
    if (OPEN_STATE_TYPES.some((type) => type === state.type)) return "open";
    throw new ShapeError(`issue ${key} has an unreadable workflow category`);
  };
}

const KEY = /^([A-Za-z][A-Za-z0-9_]*)-(\d+)$/;

/**
 * Keys by team, as Linear filters them: per team, `{ and: [team, number in
 * [...]] }`. The `and` is load-bearing: inside an `or`, Linear drops the
 * `number` clause of an element that holds a bare `{ team, number }` and
 * matches the whole team, which a batch read would then page through.
 */
function keyGroups(
  keys: ReadonlyArray<string>,
): Array<Record<string, unknown>> {
  const byTeam = new Map<string, number[]>();
  for (const key of keys) {
    const m = KEY.exec(key);
    if (m === null) continue;
    const team = (m[1] as string).toUpperCase();
    byTeam.set(team, [...(byTeam.get(team) ?? []), Number(m[2])]);
  }
  return [...byTeam].map(([team, numbers]) => ({
    and: [
      { team: { key: { eq: team } } },
      { number: { in: [...new Set(numbers)] } },
    ],
  }));
}

/** The issues one batch page holds, matching the `first` of `batchQuery`. */
const BATCH_PAGE = 50;

/**
 * `transport` for one batch read of `count` keys: a read that asks for more
 * pages than the keys can fill is not selecting them (the filter matched more
 * than the keys named), so it stops instead of reading on.
 */
function boundedBatch(
  transport: LinearTransport,
  count: number,
  pageSize: number,
): LinearTransport {
  const allowed = Math.ceil(count / pageSize) + 1;
  let sent = 0;
  return async (query, variables, signal) => {
    if (++sent > allowed)
      throw new ShapeError(
        `${count} issue(s) by key: the read is paging past its keys`,
      );
    return transport(query, variables, signal);
  };
}

function queueQuery(extra: string): string {
  return queueQueryOf("TrackerQueue", extra, "");
}

/** The queue's fields for issues named by key: archived ones included, as `batchQuery` reads them. */
function queueByKeyQuery(extra: string): string {
  return queueQueryOf("TrackerQueueByKey", extra, "includeArchived: true, ");
}

/**
 * Queue issues read in pages of `QUEUE_PAGE`: each node as
 * `shared/linear-queue-selection.ts` selects it, the selection the hub's
 * copy of a queue holds too. An issue with more than 20
 * relations either way (`shared/linear-queue-selection.ts`'s relation page)
 * is read with `listRelations` instead.
 */
function queueQueryOf(name: string, extra: string, args: string): string {
  return `
query ${name}($filter: IssueFilter!, $after: String) {
  issues(first: ${QUEUE_PAGE}, after: $after, ${args}filter: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {${queueNodeFields(extra)}
    }
  }
}`;
}

function batchQuery(extra: string): string {
  return `
query TrackerPoolIssues($filter: IssueFilter!, $after: String) {
  issues(first: ${BATCH_PAGE}, after: $after, includeArchived: true, filter: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes { ${poolFields(extra)} }
  }
}`;
}

/** The children an outline reads of each epic, so a page of epics stays near 3,000 points of Linear's 10,000. */
const OUTLINE_CHILDREN = 50;

const OUTLINES_QUERY = `
query TrackerEpicOutlines($filter: IssueFilter!, $after: String) {
  issues(first: ${BATCH_PAGE}, after: $after, includeArchived: true, filter: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {
      identifier description
      children(first: ${OUTLINE_CHILDREN}) { pageInfo { hasNextPage } nodes { identifier } }
    }
  }
}`;

/** Every team the key sees, by id, in pages of 50. */
const TEAMS_QUERY = `
query TrackerTeams($after: String) {
  teams(first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { id }
  }
}`;

/**
 * The users the queue read's assignee clause matches for `who`: by email or
 * display name, ignoring case, deactivated ones included, since an issue
 * can stay assigned to one.
 */
const USERS_QUERY = `
query TrackerAssignees($who: String!) {
  users(first: 50, includeDisabled: true, filter: { or: [{ email: { eqIgnoreCase: $who } }, { displayName: { eqIgnoreCase: $who } }] }) {
    pageInfo { hasNextPage }
    nodes { id }
  }
}`;

const CHANGES_QUERY = `
query TrackerChanges($filter: IssueFilter!) {
  issues(first: 50, filter: $filter) {
    pageInfo { hasNextPage }
    nodes { identifier updatedAt }
  }
}`;

/** The scope probe: one record of each selection, the latest first. */
const PROBE_QUERY = `
query TrackerChangeProbe($issues: IssueFilter!, $comments: CommentFilter!) {
  issues(first: 1, filter: $issues, orderBy: updatedAt) {
    nodes { identifier updatedAt }
  }
  comments(first: 1, filter: $comments, orderBy: updatedAt) {
    nodes { updatedAt issue { identifier } }
  }
}`;

/** The issues a served scope depends on: the team's issues assigned to `identities`, the issues `keys` names, and their children. */
function scopeClause(
  team: string,
  identities: ReadonlyArray<string>,
  keys: ReadonlyArray<string>,
): Record<string, unknown> {
  const groups = keyGroups(keys);
  return {
    or: [
      {
        and: [
          { team: { key: { eq: team } } },
          {
            assignee: {
              or: identities.flatMap((identity) => [
                { email: { eqIgnoreCase: identity } },
                { displayName: { eqIgnoreCase: identity } },
              ]),
            },
          },
        ],
      },
      ...groups,
      ...groups.map((g) => ({ parent: g })),
    ],
  };
}

/** The one record a probe selection returned, or `null` for none. */
function probeRecord(
  data: Record<string, unknown>,
  field: "issues" | "comments",
): ScopeChange | null {
  const nodes = record(data[field], `probed ${field}`).nodes;
  if (!Array.isArray(nodes))
    throw new ShapeError(`probed ${field}: unreadable`);
  if (nodes.length === 0) return null;
  const node = record(nodes[0], `probed ${field}[0]`);
  const key =
    field === "issues"
      ? str(node.identifier, "probed issue")
      : str(
          record(node.issue, "probed comment's issue").identifier,
          "probed comment's issue",
        );
  return { key, updatedAt: str(node.updatedAt, `probed ${field}[0]`) };
}

function assigneeClause(identity: string): Record<string, unknown> {
  return {
    assignee: {
      or: [
        { email: { eqIgnoreCase: identity } },
        { displayName: { eqIgnoreCase: identity } },
      ],
    },
  };
}

/** One direction of an issue's relations, with each other issue's state; `null` when the page did not hold them all. */
function relationsOf(
  conn: unknown,
  where: string,
  other: "relatedIssue" | "issue",
  parse: QueueOptions["parseRelation"],
): QueueRelation[] | null {
  const c = record(conn, where);
  if (
    !Array.isArray(c.nodes) ||
    !isRecord(c.pageInfo) ||
    typeof c.pageInfo.hasNextPage !== "boolean"
  )
    throw new ShapeError(`${where}: unreadable`);
  if (c.pageInfo.hasNextPage) return null;
  return c.nodes.flatMap((raw, i) => {
    const node = record(raw, `${where}[${i}]`);
    const related = record(node[other], `${where}[${i}].${other}`);
    const state = isRecord(related.state) ? related.state.type : null;
    return parse(raw, `${where}[${i}]`, other).map((r) => ({
      ...r,
      state: typeof state === "string" ? state : null,
    }));
  });
}

function parseQueueIssue(
  raw: unknown,
  opts: QueueOptions,
): WithEstimate<CoreQueueIssue> {
  const n = record(raw, "queue issue");
  const issue = opts.parsePool(n);
  const where = `queue issue ${issue.identifier}`;
  const out = relationsOf(
    n.relations,
    `${where}.relations`,
    "relatedIssue",
    opts.parseRelation,
  );
  const into = relationsOf(
    n.inverseRelations,
    `${where}.inverseRelations`,
    "issue",
    opts.parseRelation,
  );
  let parent: CoreQueueIssue["parent"] = null;
  if (n.parent !== null && n.parent !== undefined) {
    const p = record(n.parent, `${where}.parent`);
    parent = {
      issue: opts.parsePool(p),
      description: typeof p.description === "string" ? p.description : "",
      parent: isRecord(p.parent)
        ? str(p.parent.identifier, `${where}.parent.parent.identifier`)
        : null,
    };
  }
  return {
    ...issue,
    relations: out === null || into === null ? null : [...out, ...into],
    parent,
  };
}

/**
 * The issues named by `wanted`, read in pages of `read.query` and parsed by
 * `parse`, by upper-case key; one the list does not hold (archived, or moved
 * to another team) is absent.
 */
async function readByKey<T extends { identifier: string }>(
  opts: QueueOptions,
  read: { query: string; size: number; what: string },
  wanted: ReadonlyArray<string>,
  parse: (node: unknown) => T,
  signal?: AbortSignal,
): Promise<Map<string, T>> {
  const found = new Map<string, T>();
  const keys = wanted.filter((key) => KEY.test(key));
  const nodes = await readBatches(keys, read.size, (chunk) => {
    refuseStopped(signal);
    return opts.pageAll(
      boundedBatch(opts.transport, chunk.length, read.size),
      read.query,
      { filter: { or: keyGroups(chunk) } },
      (d) => d.issues,
      `${chunk.length} issue(s) by key ${read.what}`.trim(),
      signal,
    );
  });
  for (const node of nodes) {
    const issue = parse(node);
    found.set(issue.identifier.toUpperCase(), issue);
  }
  return found;
}

/** One node of `OUTLINES_QUERY`; `children` is `null` when it has a further page. */
function parseOutline(raw: unknown) {
  const node = record(raw, "epic outline");
  const identifier = str(node.identifier, "epic outline.identifier");
  const where = `epic ${identifier}.children`;
  const conn = record(node.children, where);
  if (
    !Array.isArray(conn.nodes) ||
    !isRecord(conn.pageInfo) ||
    typeof conn.pageInfo.hasNextPage !== "boolean"
  )
    throw new ShapeError(`${where}: unreadable`);
  return {
    identifier,
    description: typeof node.description === "string" ? node.description : "",
    children: conn.pageInfo.hasNextPage
      ? null
      : conn.nodes.map((child) => str(record(child, where).identifier, where)),
  };
}

/** The ids of every team the key sees, sorted. */
async function readTeamIds(
  transport: LinearTransport,
  pageAll: Pager,
  options?: FacetReadOptions,
): Promise<string[]> {
  const signal = readSignal(options);
  refuseStopped(signal);
  const nodes = await pageAll(
    transport,
    TEAMS_QUERY,
    {},
    (d) => d.teams,
    "the teams the key sees",
    signal,
  );
  return nodes
    .map((node, i) => str(record(node, `teams[${i}]`).id, `teams[${i}]`))
    .sort((a, b) => a.localeCompare(b));
}

/** The user ids the queue read's assignee clause matches for `identity`, sorted; null past one page. */
async function readAssignees(
  transport: LinearTransport,
  identity: string,
  options?: FacetReadOptions,
): Promise<string[] | null> {
  const signal = readSignal(options);
  refuseStopped(signal);
  const data = record(
    await transport(USERS_QUERY, { who: identity }, signal),
    "data",
  );
  const users = record(data.users, "users");
  if (
    !Array.isArray(users.nodes) ||
    !isRecord(users.pageInfo) ||
    typeof users.pageInfo.hasNextPage !== "boolean"
  )
    throw new ShapeError("users: unreadable");
  if (users.pageInfo.hasNextPage) return null;
  return users.nodes
    .map((node, i) => str(record(node, `users[${i}]`).id, `users[${i}]`))
    .sort((a, b) => a.localeCompare(b));
}

type QueueOperations = Required<
  Pick<
    CoreTracker,
    | "dispatchSource"
    | "queueIssues"
    | "queueIssuesByKey"
    | "poolIssues"
    | "changedSince"
    | "changeProbe"
    | "epicOutlines"
  >
>;

export function queueOperations(opts: QueueOptions): QueueOperations {
  const { team, states, transport, pageAll } = opts;
  const queue = queueQuery(opts.extra);
  const queueByKey = queueByKeyQuery(opts.extra);
  const batch = batchQuery(opts.extra);
  const rawOptions = { ...opts, extra: NATIVE_EXTRA };
  const requirements = [
    "triage",
    "backlog",
    "todo",
    "blocked",
    "in_progress",
    "pr_open",
  ]
    .map((state) => states[state as CanonicalState])
    .filter((name): name is string => name != null)
    .map((name) => `queue-state:${name}`);
  const demand = demandOf(requirements);
  const rawQuery = queueQuery(NATIVE_EXTRA).replace(
    "query TrackerQueue(",
    "query TrackerNativeQueue(",
  );
  const rawOf = (node: unknown): DispatchRawIssue => {
    const read = parseQueueIssue(node, rawOptions);
    return {
      identifier: read.identifier,
      value: read,
      relations: read.relations,
      parent:
        read.parent === null
          ? null
          : {
              ...read.parent,
              issue: {
                identifier: read.parent.issue.identifier,
                value: read.parent.issue,
              },
            },
    };
  };
  return {
    dispatchSource: {
      ...assignerReads({ team, transport, pageAll }),
      persistent: dispatchPersistent(transport),
      requirements,
      configure: (union) => demand.configure(union),
      get shape() {
        return demand.shape;
      },
      credential: async (options?: FacetReadOptions) => {
        const signal = readSignal(options);
        refuseStopped(signal);
        const credential = await dispatchCredential(transport);
        refuseStopped(signal);
        return credential;
      },
      async queue(identity: string, options?: FacetReadOptions) {
        const signal = readSignal(options);
        refuseStopped(signal);
        const nodes = await pageAll(
          transport,
          rawQuery,
          {
            filter: {
              and: [
                { team: { key: { eq: team } } },
                assigneeClause(identity),
                {
                  state: {
                    name: {
                      in: [...demand.selectors]
                        .filter((name) => name.startsWith("queue-state:"))
                        .map((name) => name.slice(12)),
                    },
                  },
                },
              ],
            },
          },
          (d) => d.issues,
          `the native queue of ${identity}`,
          signal,
        );
        return inQueueOrder(nodes).map(rawOf);
      },
      rawRow: rawOf,
      teams: (options?: FacetReadOptions) =>
        readTeamIds(transport, pageAll, options),
      assignees: (identity: string, options?: FacetReadOptions) =>
        readAssignees(transport, identity, options),
      async issue(key: string, options?: FacetReadOptions) {
        const signal = readSignal(options);
        refuseStopped(signal);
        const found = await readByKey(
          rawOptions,
          {
            query: queueByKeyQuery("estimate"),
            size: QUEUE_PAGE,
            what: "with their native fields",
          },
          [key],
          rawOf,
          signal,
        );
        return found.get(key.toUpperCase()) ?? null;
      },
      async issues(keys: ReadonlyArray<string>, options?: FacetReadOptions) {
        const signal = readSignal(options);
        refuseStopped(signal);
        return readByKey(
          rawOptions,
          {
            query: queueByKeyQuery("estimate"),
            size: QUEUE_PAGE,
            what: "with their native fields",
          },
          keys,
          rawOf,
          signal,
        );
      },
      async children(key: string, options?: FacetReadOptions) {
        const signal = readSignal(options);
        refuseStopped(signal);
        const query = poolQueries("estimate").openChildren;
        const nodes = await pageAll(
          transport,
          query,
          {
            id: key,
            filter: {
              and: [
                { team: { key: { eq: team } } },
                {
                  state: {
                    type: { nin: ["completed", "canceled", "duplicate"] },
                  },
                },
              ],
            },
          },
          (d) => record(d.issue, `issue ${key}`).children,
          `native children of ${key}`,
          signal,
        );
        return nodes.map((value) => {
          const read = opts.parsePool(value);
          return { identifier: read.identifier, value: read };
        });
      },
      project: async (raw: DispatchRawIssue, options?: FacetReadOptions) => {
        refuseStopped(readSignal(options));
        return raw.value as WithEstimate<CorePoolIssue>;
      },
    },
    async queueIssues(
      identity: string,
      wanted: ReadonlyArray<CanonicalState>,
      signal?: AbortSignal,
    ): Promise<WithEstimate<CoreQueueIssue>[]> {
      if (wanted.length === 0)
        throw new ShapeError("a queue read needs at least one state");
      const filter = {
        and: [
          { team: { key: { eq: team } } },
          assigneeClause(identity),
          { state: { name: { in: wanted.map((s) => states[s]) } } },
        ],
      };
      const nodes = await pageAll(
        transport,
        queue,
        { filter },
        (d) => d.issues,
        `the queue of ${identity}`,
        signal,
      );
      return nodes.map((n) => parseQueueIssue(n, opts));
    },

    async queueIssuesByKey(
      keys: ReadonlyArray<string>,
      signal?: AbortSignal,
    ): Promise<Map<string, WithEstimate<CoreQueueIssue>>> {
      const wanted = [...new Set(keys)];
      const found = await readByKey(
        opts,
        { query: queueByKey, size: QUEUE_PAGE, what: "with their relations" },
        wanted,
        (node) => parseQueueIssue(node, opts),
        signal,
      );
      const out = new Map<string, WithEstimate<CoreQueueIssue>>();
      for (const key of wanted) {
        const hit = found.get(key.toUpperCase());
        if (hit !== undefined) out.set(key, hit);
      }
      return out;
    },

    async poolIssues(
      keys: ReadonlyArray<string>,
      signal?: AbortSignal,
    ): Promise<Map<string, WithEstimate<CorePoolIssue> | null>> {
      const wanted = [...new Set(keys)];
      const found = await readByKey(
        opts,
        { query: batch, size: BATCH_PAGE, what: "" },
        wanted,
        opts.parsePool,
        signal,
      );
      const out = new Map<string, WithEstimate<CorePoolIssue> | null>();
      for (const key of wanted) {
        const hit = found.get(key.toUpperCase());
        out.set(key, hit ?? (await opts.poolIssue(key, signal)));
      }
      return out;
    },

    async epicOutlines(keys: ReadonlyArray<string>, options) {
      const signal = readSignal(options);
      refuseStopped(signal);
      const found = await readByKey(
        opts,
        {
          query: OUTLINES_QUERY,
          size: BATCH_PAGE,
          what: "with their children",
        },
        [...new Set(keys)],
        parseOutline,
        signal,
      );
      const out = new Map<string, EpicOutline>();
      for (const { identifier, description, children } of found.values())
        if (children !== null) out.set(identifier, { description, children });
      return out;
    },

    async changedSince(
      query: ChangeQuery,
      signal?: AbortSignal,
    ): Promise<ChangeAnswer> {
      const filter = {
        and: [
          { updatedAt: { gt: query.since } },
          scopeClause(team, query.identities ?? [query.identity], query.keys),
        ],
      };
      const data = record(
        await transport(CHANGES_QUERY, { filter }, signal),
        "data",
      );
      const conn = record(data.issues, "changed issues");
      const nodes = conn.nodes;
      if (
        !Array.isArray(nodes) ||
        !isRecord(conn.pageInfo) ||
        typeof conn.pageInfo.hasNextPage !== "boolean"
      )
        throw new ShapeError("changed issues: unreadable");
      const changed = nodes.map((n, i) => record(n, `changed issues[${i}]`));
      // ISO 8601 UTC timestamps order by code unit, so the latest is the max.
      const latest = changed
        .map((n) => n.updatedAt)
        .filter((t): t is string => typeof t === "string")
        .reduce<string | null>(
          (max, t) => (max === null || t > max ? t : max),
          null,
        );
      return {
        keys: changed.map((n, i) => str(n.identifier, `changed issues[${i}]`)),
        complete: !conn.pageInfo.hasNextPage,
        latest,
      };
    },

    async changeProbe(
      query: ScopeChangeQuery,
      signal?: AbortSignal,
    ): Promise<ScopeChangeAnswer> {
      const scope = scopeClause(team, query.identities, query.keys);
      const data = record(
        await transport(
          PROBE_QUERY,
          {
            issues: { and: [{ updatedAt: { gt: query.since.issues } }, scope] },
            comments: {
              and: [
                { updatedAt: { gt: query.since.comments } },
                { issue: scope },
              ],
            },
          },
          signal,
        ),
        "data",
      );
      return {
        issue: probeRecord(data, "issues"),
        comment: probeRecord(data, "comments"),
      };
    },
  };
}
