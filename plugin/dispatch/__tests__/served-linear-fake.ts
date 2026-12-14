/**
 * A fake Linear workspace behind a `LinearTransport`: it answers the
 * queries the served walk sends (the queue, the change probe, lookups by
 * key, one issue, an assignment's history, the team's lead) from an
 * in-memory model of the team's issues, and counts every request by
 * operation name.
 */
import { parseTrackerConfig } from "../../skills/do-item/scripts/lib/tracker/config.ts";
import {
  type LinearTransport,
  linearTracker,
} from "../../skills/do-item/scripts/lib/tracker/linear.ts";
import type { Tracker } from "../../skills/do-item/scripts/lib/tracker/port.ts";

/** A Linear person as the assignment history and a team-member read carry one. */
export interface FakeActor {
  id: string;
  name: string;
  guest: boolean;
  teams: { nodes: Array<{ key: string }> };
}

/** The team's lead: who made an assignment when an issue names no other actor. */
const LEAD: FakeActor = {
  id: "lead",
  name: "lead",
  guest: false,
  teams: { nodes: [{ key: "ENG" }] },
};

export interface FakeIssue {
  identifier: string;
  state: { name: string; type: string };
  assignee: string | null;
  updatedAt: string;
  labels: string[];
  parent: string | null;
  description: string;
  /** Keys of the issues that block this one. */
  blockedBy: string[];
  /** Who made its assignment; the team's lead when absent. */
  assigner?: FakeActor;
  /**
   * What its assignment history answers: the assignment by a team member
   * (`assigned`, the default), no assignment of the assignee (`none`), an
   * assignment made by no user (`no-user`), malformed nodes (`no-actor`
   * omits the actor, `bad-target` has an unreadable target), or a failed
   * read (`fail`).
   */
  history?:
    | "assigned"
    | "none"
    | "no-user"
    | "no-actor"
    | "bad-target"
    | "fail";
}

const STATE_IDS: Record<string, string> = {};
/** The state names an assigned-issues filter asks for: its third clause. */
const statesOf = (and: Array<Record<string, unknown>>): string[] =>
  (and[2]?.state as { name: { in: string[] } } | undefined)?.name.in ?? [];
/** The relations a queue read asks for in each direction; more are left to `listRelations`. */
const RELATION_PAGE = 20;
/** The first `size` nodes of a connection that says whether there are more. */
const firstPage = (nodes: unknown[], size: number) => ({
  pageInfo: { hasNextPage: nodes.length > size, endCursor: null },
  nodes: nodes.slice(0, size),
});
/** One page of a connection as the query asks: its page size, the cursor an offset. */
function paged<T>(
  all: T[],
  query: string,
  variables: Record<string, unknown>,
  field: "issues" | "children",
  node: (item: T) => unknown,
) {
  const size = Number(
    new RegExp(`${field}\\(first: (\\d+)`).exec(query)?.[1] ?? 50,
  );
  const from = Number(variables.after ?? 0);
  const more = from + size < all.length;
  return {
    pageInfo: {
      hasNextPage: more,
      endCursor: more ? String(from + size) : null,
    },
    nodes: all.slice(from, from + size).map(node),
  };
}
const page = (nodes: unknown[]) => ({
  pageInfo: { hasNextPage: false, endCursor: null },
  nodes,
});

export class FakeLinear {
  readonly issues = new Map<string, FakeIssue>();
  readonly requests: string[] = [];
  /** The ids of the teams the key sees. */
  teams = ["team-eng"];

  /**
   * The queue rows a hub's copy of the team would answer: each open issue
   * assigned to one of `assignees` (a user's id is the name it is assigned
   * by) in one of `states`, as the queue read selects it.
   */
  queueRows(assignees: readonly string[], states: readonly string[]) {
    return [...this.issues.values()]
      .filter(
        (i) =>
          i.assignee !== null &&
          assignees.includes(i.assignee) &&
          states.includes(i.state.name) &&
          !["completed", "canceled"].includes(i.state.type),
      )
      .map((i) => this.queueNode(i));
  }

  add(issue: Partial<FakeIssue> & { identifier: string }): void {
    this.issues.set(issue.identifier, {
      state: { name: "Todo", type: "unstarted" },
      assignee: null,
      updatedAt: "2026-11-01T00:00:00.000Z",
      labels: [],
      parent: null,
      description: "",
      blockedBy: [],
      assigner: LEAD,
      ...issue,
    });
  }

  /** Change an issue as a person would: its update time moves. */
  touch(key: string, at: string, change: Partial<FakeIssue> = {}): void {
    const issue = this.issues.get(key);
    if (issue === undefined) throw new Error(`no ${key}`);
    Object.assign(issue, change, { updatedAt: at });
  }

  tracker(): Tracker {
    return linearTracker({
      team: "ENG",
      states: parseTrackerConfig({}).states,
      transport: this.transport,
    });
  }

  count(): number {
    return this.requests.length;
  }

  private pool(i: FakeIssue): Record<string, unknown> {
    STATE_IDS[i.state.name] ??= `state-${Object.keys(STATE_IDS).length}`;
    return {
      identifier: i.identifier,
      title: i.identifier,
      url: null,
      priority: 2,
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: i.updatedAt,
      state: { id: STATE_IDS[i.state.name], ...i.state },
      assignee:
        i.assignee === null ? null : { id: i.assignee, name: i.assignee },
      labels: {
        pageInfo: { hasNextPage: false },
        nodes: i.labels.map((name) => ({ name })),
      },
      allChildren: {
        nodes: [...this.issues.values()]
          .filter((c) => c.parent === i.identifier)
          .map((c) => ({ id: c.identifier })),
      },
      children: {
        pageInfo: { hasNextPage: false },
        nodes: [...this.issues.values()]
          .filter(
            (c) =>
              c.parent === i.identifier &&
              !["completed", "canceled"].includes(c.state.type),
          )
          .map((c) => ({ id: c.identifier })),
      },
    };
  }

  private related(key: string) {
    const other = this.issues.get(key);
    return {
      identifier: key,
      state: { type: other?.state.type ?? "unstarted" },
    };
  }

  private queueNode(i: FakeIssue): Record<string, unknown> {
    const blocks = [...this.issues.values()].filter((o) =>
      o.blockedBy.includes(i.identifier),
    );
    const parent = i.parent === null ? null : this.issues.get(i.parent);
    return {
      ...this.pool(i),
      relations: firstPage(
        blocks.map((o) => ({
          type: "blocks",
          relatedIssue: this.related(o.identifier),
        })),
        RELATION_PAGE,
      ),
      inverseRelations: firstPage(
        i.blockedBy.map((k) => ({ type: "blocks", issue: this.related(k) })),
        RELATION_PAGE,
      ),
      parent:
        parent === undefined || parent === null
          ? null
          : {
              ...this.pool(parent),
              description: parent.description,
              parent:
                parent.parent === null ? null : { identifier: parent.parent },
            },
    };
  }

  /**
   * Whether an issue matches one `{ and: [{ team }, { number in }] }` group.
   * Linear drops the `number` clause of a bare `{ team, number }` element
   * of an `or` and matches the whole team, so the fake does too.
   */
  private inGroup(i: FakeIssue, g: Record<string, unknown>): boolean {
    const clauses = (g.and as Array<Record<string, unknown>> | undefined) ?? [
      { team: g.team },
    ];
    const [prefix, n] = i.identifier.split("-");
    return clauses.every((c) => {
      if ("team" in c)
        return prefix === (c.team as { key: { eq: string } }).key.eq;
      return (c.number as { in: number[] }).in.includes(Number(n));
    });
  }

  private assignedTo(i: FakeIssue, clause: Record<string, unknown>): boolean {
    const or = (
      clause.assignee as { or: Array<Record<string, { eqIgnoreCase: string }>> }
    ).or;
    return (
      i.assignee !== null &&
      or.some(
        (match) =>
          i.assignee ===
          (match.email?.eqIgnoreCase ?? match.displayName?.eqIgnoreCase),
      )
    );
  }

  private relations(key: string, inverse: boolean) {
    const nodes = inverse
      ? (this.issues.get(key)?.blockedBy ?? []).map((k) => ({
          id: `${k}>${key}`,
          type: "blocks",
          issue: { identifier: k },
        }))
      : [...this.issues.values()]
          .filter((o) => o.blockedBy.includes(key))
          .map((o) => ({
            id: `${key}>${o.identifier}`,
            type: "blocks",
            relatedIssue: { identifier: o.identifier },
          }));
    return {
      issue: { [inverse ? "inverseRelations" : "relations"]: page(nodes) },
    };
  }

  private changes(
    all: FakeIssue[],
    query: string,
    filter: Record<string, unknown>,
  ) {
    const [{ updatedAt }, { or }] = filter.and as [
      { updatedAt: { gt: string } },
      { or: Array<Record<string, unknown>> },
    ];
    const nodes = all.filter((i) => {
      if (i.updatedAt <= updatedAt.gt) return false;
      return or.some((c) => {
        const clauses = c.and as Array<Record<string, unknown>> | undefined;
        if (clauses?.some((x) => "assignee" in x))
          return clauses.every((x) =>
            "assignee" in x
              ? this.assignedTo(i, x)
              : this.inGroup(i, { and: [x] }),
          );
        if ("parent" in c) {
          const parent =
            i.parent === null ? undefined : this.issues.get(i.parent);
          return (
            parent !== undefined &&
            this.inGroup(parent, c.parent as Record<string, unknown>)
          );
        }
        return this.inGroup(i, c);
      });
    });
    const size = Number(/issues\(first: (\d+)/.exec(query)?.[1] ?? 50);
    return {
      issues: {
        pageInfo: { hasNextPage: nodes.length > size },
        nodes: nodes
          .slice(0, size)
          .map((i) => ({ identifier: i.identifier, updatedAt: i.updatedAt })),
      },
    };
  }

  readonly transport: LinearTransport = async (query, variables) => {
    if (/\bpriorityestimate\b/.test(query))
      throw new Error("unknown Linear field priorityestimate");
    const op = /query (\w+)/.exec(query)?.[1] ?? "anonymous";
    this.requests.push(op);
    const all = [...this.issues.values()];
    const filter = (variables.filter ?? {}) as Record<string, unknown>;
    switch (op) {
      case "TrackerNativeQueue":
      case "TrackerQueue": {
        const and = (filter.and ?? []) as Array<Record<string, unknown>>;
        const states = statesOf(and);
        const nodes = all.filter(
          (i) =>
            this.assignedTo(i, and[1] as Record<string, unknown>) &&
            states.includes(i.state.name),
        );
        return {
          issues: paged(nodes, query, variables, "issues", (i) =>
            this.queueNode(i),
          ),
        };
      }
      case "TrackerPool": {
        const and = (filter.and ?? []) as Array<Record<string, unknown>>;
        const states = statesOf(and);
        return {
          issues: page(
            all
              .filter(
                (i) =>
                  this.assignedTo(i, and[1] as Record<string, unknown>) &&
                  states.includes(i.state.name),
              )
              .map((i) => this.pool(i)),
          ),
        };
      }
      case "TrackerRelations":
      case "TrackerInverseRelations": {
        const key = String(variables.id);
        const inverse = op === "TrackerInverseRelations";
        return this.relations(key, inverse);
      }
      case "TrackerChanges":
        return this.changes(all, query, filter);
      case "TrackerPoolIssues": {
        const groups = (filter.or ?? []) as Array<Record<string, unknown>>;
        const nodes = all.filter((i) => groups.some((g) => this.inGroup(i, g)));
        return {
          issues: paged(nodes, query, variables, "issues", (i) => this.pool(i)),
        };
      }
      case "TrackerQueueByKey": {
        const groups = (filter.or ?? []) as Array<Record<string, unknown>>;
        const nodes = all.filter((i) => groups.some((g) => this.inGroup(i, g)));
        return {
          issues: paged(nodes, query, variables, "issues", (i) =>
            this.queueNode(i),
          ),
        };
      }
      case "TrackerOpenChildren": {
        const children = all.filter(
          (c) =>
            c.parent === String(variables.id) &&
            !["completed", "canceled"].includes(c.state.type),
        );
        return {
          issue: {
            children: paged(children, query, variables, "children", (c) =>
              this.pool(c),
            ),
          },
        };
      }
      case "TrackerChildren": {
        const children = all.filter(
          (child) => child.parent === String(variables.id),
        );
        return {
          issue: {
            children: paged(
              children,
              query,
              variables,
              "children",
              (child) => ({
                identifier: child.identifier,
                title: child.identifier,
                state: child.state,
                labels: {
                  pageInfo: { hasNextPage: false },
                  nodes: child.labels.map((name) => ({ name })),
                },
              }),
            ),
          },
        };
      }
      case "TrackerPoolIssue": {
        const i = this.issues.get(String(variables.id));
        return { issue: i === undefined ? null : this.pool(i) };
      }
      case "TrackerIssue": {
        const i = this.issues.get(String(variables.id));
        if (i === undefined) return { issue: null };
        const children = [...this.issues.values()].filter(
          (child) => child.parent === i.identifier,
        );
        return {
          issue: {
            id: i.identifier,
            identifier: i.identifier,
            title: i.identifier,
            description: i.description,
            url: null,
            updatedAt: i.updatedAt,
            archivedAt: null,
            priority: 2,
            state: i.state,
            labels: {
              pageInfo: { hasNextPage: false },
              nodes: i.labels.map((name) => ({ name })),
            },
            parent:
              i.parent === null
                ? null
                : { identifier: i.parent, title: i.parent },
            children: firstPage(
              children.map((child) => ({
                identifier: child.identifier,
                title: child.identifier,
                state: child.state,
                labels: {
                  pageInfo: { hasNextPage: false },
                  nodes: child.labels.map((name) => ({ name })),
                },
              })),
              25,
            ),
            assignee: i.assignee === null ? null : { name: i.assignee },
            project: null,
          },
        };
      }
      case "TrackerTeams":
        return { teams: page(this.teams.map((id) => ({ id }))) };
      case "TrackerAssignees": {
        const who = String(variables.who);
        return {
          users: page(all.some((i) => i.assignee === who) ? [{ id: who }] : []),
        };
      }
      case "TrackerUsers": {
        // A user's id is the email or display name it is assigned by.
        const who = String(variables.who);
        return {
          users: {
            nodes: all.some((i) => i.assignee === who)
              ? [{ id: who, name: who }]
              : [],
          },
        };
      }
      case "TrackerAssignmentHistory": {
        const i = this.issues.get(String(variables.id));
        if (i?.history === "fail")
          throw new Error(`the history of ${i.identifier} cannot be read`);
        const user = {
          id: i?.assignee,
          email: i?.assignee,
          displayName: i?.assignee,
          name: i?.assignee,
        };
        return {
          issue: {
            assignee: user,
            history: page(
              i?.history === "none"
                ? []
                : [
                    {
                      id: "h1",
                      createdAt: "2026-10-02T00:00:00.000Z",
                      toAssignee: i?.history === "bad-target" ? "broken" : user,
                      ...(i?.history === "no-actor"
                        ? {}
                        : {
                            actor:
                              i?.history === "no-user" ||
                              i?.history === "bad-target"
                                ? null
                                : (i?.assigner ?? LEAD),
                          }),
                    },
                  ],
            ),
          },
        };
      }
      case "TrackerTeamMember": {
        // A known assigner answers with the standing its history carries;
        // the lead is always known, and an unknown id is not found.
        const known = all.flatMap((i) =>
          i.assigner === undefined ? [] : [i.assigner],
        );
        const user =
          variables.id === "lead"
            ? LEAD
            : (known.find((a) => a.id === variables.id) ?? null);
        return { user };
      }
      default:
        throw new Error(`the fake Linear does not answer ${op}`);
    }
  };
}
