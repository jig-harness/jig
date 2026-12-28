/**
 * A fake Linear team behind the real Linear adapter's transport: it answers
 * each GraphQL operation the planner's reads and writes cause, in Linear's
 * response shape, from a small in-memory model that the mutations change, so
 * the planner's read-backs and its final re-read see what it wrote.
 */

import type { LinearTransport } from "../../../../packages/harness/src/shared/tracker/linear.ts";
import { Defect } from "../../../../plugin/shared/outcome.ts";

interface FakeState {
  id: string;
  name: string;
  type: string;
}

/** The workflow states of the team; Linear keeps a duplicate as a canceled state. */
const LINEAR_STATES: FakeState[] = [
  { id: "st-backlog", name: "Backlog", type: "backlog" },
  { id: "st-todo", name: "Todo", type: "unstarted" },
  { id: "st-progress", name: "In Progress", type: "started" },
  { id: "st-ops", name: "Ops Pending", type: "started" },
  { id: "st-done", name: "Done", type: "completed" },
  { id: "st-canceled", name: "Canceled", type: "canceled" },
  { id: "st-duplicate", name: "Duplicate", type: "canceled" },
];

export interface FakeIssue {
  identifier: string;
  title: string;
  description: string;
  priority: number;
  labels: string[];
  state: string;
  parent: string | null;
}

export interface FakeRelation {
  id: string;
  type: "blocks" | "duplicate" | "related";
  from: string;
  to: string;
}

export interface Seen {
  op: string;
  variables: Record<string, unknown>;
}

export function fakeIssue(
  identifier: string,
  over: Partial<FakeIssue> = {},
): FakeIssue {
  return {
    identifier,
    title: `Title ${identifier}`,
    description: "",
    priority: 3,
    labels: ["small"],
    state: "Todo",
    parent: null,
    ...over,
  };
}

const idOf = (key: string) => `uuid-${key}`;
const keyOf = (id: string) => id.replace(/^uuid-/, "");
const page = (nodes: unknown[]) => ({
  pageInfo: { hasNextPage: false, endCursor: null },
  nodes,
});

export class FakeLinear {
  readonly issues = new Map<string, FakeIssue>();
  relations: FakeRelation[] = [];
  readonly comments: Array<{ issue: string; body: string }> = [];
  /** Every request, in order. */
  readonly seen: Seen[] = [];
  /** What Linear does to Markdown it saves. */
  rewriteMarkdown: (text: string) => string = (text) => text;
  /** Runs before a mutation is applied; a test changes the team here, as a person would. */
  beforeMutation: (op: string, variables: Record<string, unknown>) => void =
    () => undefined;
  /** Operations whose mutation Linear reports as `success: false`. */
  refuse = new Set<string>();
  private nextRelation = 1;

  constructor(issues: FakeIssue[] = []) {
    for (const issue of issues) this.issues.set(issue.identifier, issue);
  }

  relate(type: FakeRelation["type"], from: string, to: string): this {
    this.relations.push({
      id: `rel-${this.nextRelation++}`,
      type,
      from,
      to,
    });
    return this;
  }

  issue(key: string): FakeIssue {
    const found = this.issues.get(key);
    if (found === undefined) throw new Defect(`fixture: no issue ${key}`);
    return found;
  }

  private stateOf(issue: FakeIssue): FakeState {
    const found = LINEAR_STATES.find((s) => s.name === issue.state);
    if (found === undefined)
      throw new Defect(`fixture: no state ${issue.state}`);
    return found;
  }

  private labelConn(issue: FakeIssue) {
    return page(issue.labels.map((name) => ({ name })));
  }

  private children(key: string): FakeIssue[] {
    return [...this.issues.values()].filter((i) => i.parent === key);
  }

  /** The nodes `issueQuery`, `TrackerChildren` and the pool queries read. */
  private summary(issue: FakeIssue) {
    const { name, type } = this.stateOf(issue);
    return {
      identifier: issue.identifier,
      title: issue.title,
      state: { name, type },
      labels: this.labelConn(issue),
    };
  }

  private poolNode(issue: FakeIssue) {
    const kids = this.children(issue.identifier);
    const open = kids.filter((k) => {
      const { type } = this.stateOf(k);
      return type !== "completed" && type !== "canceled";
    });
    return {
      identifier: issue.identifier,
      title: issue.title,
      url: `https://linear.example/eng/issue/${issue.identifier}`,
      priority: issue.priority,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
      state: this.stateOf(issue),
      assignee: null,
      labels: this.labelConn(issue),
      allChildren: {
        nodes: kids.slice(0, 1).map((k) => ({ id: idOf(k.identifier) })),
      },
      children: {
        pageInfo: { hasNextPage: false },
        nodes: open.slice(0, 1).map((k) => ({ id: idOf(k.identifier) })),
      },
    };
  }

  private fullNode(issue: FakeIssue) {
    const parent =
      issue.parent === null
        ? null
        : { identifier: issue.parent, title: this.issue(issue.parent).title };
    return {
      id: idOf(issue.identifier),
      identifier: issue.identifier,
      title: issue.title,
      description: issue.description,
      url: `https://linear.example/eng/issue/${issue.identifier}`,
      updatedAt: "2026-01-02T00:00:00.000Z",
      archivedAt: null,
      priority: issue.priority,
      state: (({ name, type }) => ({ name, type }))(this.stateOf(issue)),
      labels: this.labelConn(issue),
      parent,
      children: {
        pageInfo: { hasNextPage: false },
        nodes: this.children(issue.identifier).map((k) => this.summary(k)),
      },
      assignee: null,
      project: null,
    };
  }

  /** A node of `TrackerQueueByKey`: the pool's fields, the relations both ways and the parent. */
  private queueNode(issue: FakeIssue) {
    const key = issue.identifier;
    const other = (k: string) => ({
      identifier: k,
      state: { type: this.stateOf(this.issue(k)).type },
    });
    return {
      ...this.poolNode(issue),
      relations: page(
        this.relations
          .filter((r) => r.from === key)
          .map((r) => ({ type: r.type, relatedIssue: other(r.to) })),
      ),
      inverseRelations: page(
        this.relations
          .filter((r) => r.to === key)
          .map((r) => ({ type: r.type, issue: other(r.from) })),
      ),
      parent:
        issue.parent === null
          ? null
          : {
              ...this.poolNode(this.issue(issue.parent)),
              description: this.issue(issue.parent).description,
              parent: null,
            },
    };
  }

  /** The issues a read by key names: `{ or: [{ and: [{ team }, { number: { in } }] }] }`. */
  private named(variables: Record<string, unknown>): FakeIssue[] {
    const filter = variables.filter as {
      or: Array<{ and: Array<{ number?: { in: number[] } }> }>;
    };
    return filter.or
      .flatMap((group) => group.and.flatMap((c) => c.number?.in ?? []))
      .flatMap((n) => this.found(`ENG-${n}`) ?? []);
  }

  private found(key: unknown): FakeIssue | null {
    return this.issues.get(String(key)) ?? null;
  }

  private mutation(op: string, variables: Record<string, unknown>) {
    this.beforeMutation(op, variables);
    return !this.refuse.has(op);
  }

  readonly transport: LinearTransport = async (query, variables) => {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "?";
    this.seen.push({ op, variables });
    switch (op) {
      case "TrackerTeam":
        return {
          teams: {
            pageInfo: { hasNextPage: false },
            nodes: [{ id: "team-eng", key: "ENG" }],
          },
        };
      case "TrackerIssue": {
        const issue = this.found(variables.id);
        return { issue: issue === null ? null : this.fullNode(issue) };
      }
      case "TrackerChildren": {
        const issue = this.issue(String(variables.id));
        return {
          issue: {
            children: page(
              this.children(issue.identifier).map((k) => this.summary(k)),
            ),
          },
        };
      }
      case "TrackerPoolIssue": {
        const issue = this.found(variables.id);
        return { issue: issue === null ? null : this.poolNode(issue) };
      }
      case "TrackerPoolIssues":
        return {
          issues: page(this.named(variables).map((i) => this.poolNode(i))),
        };
      case "TrackerQueueByKey":
        return {
          issues: page(this.named(variables).map((i) => this.queueNode(i))),
        };
      case "TrackerEpicOutlines":
        return {
          issues: page(
            this.named(variables).map((i) => ({
              identifier: i.identifier,
              description: i.description,
              children: page(
                this.children(i.identifier).map(({ identifier }) => ({
                  identifier,
                })),
              ),
            })),
          ),
        };
      case "TrackerPool": {
        const filter = JSON.stringify(variables.filter);
        const wanted = [
          ...filter.matchAll(/"name":\{"in":\[([^\]]*)\]/g),
        ].flatMap((m) =>
          [...(m[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1]),
        );
        return {
          issues: page(
            [...this.issues.values()]
              .filter((i) => {
                const { type } = this.stateOf(i);
                return (
                  type !== "completed" &&
                  type !== "canceled" &&
                  i.labels.some((l) => wanted.includes(l))
                );
              })
              .map((i) => this.poolNode(i)),
          ),
        };
      }
      case "TrackerLabels":
        return {
          issueLabels: page(
            [
              ...new Set([...this.issues.values()].flatMap((i) => i.labels)),
            ].map((name) => ({
              id: `lbl-${name}`,
              name,
              isGroup: false,
              parent: null,
            })),
          ),
        };
      case "TrackerRelations":
        return {
          issue: {
            relations: page(
              this.relations
                .filter((r) => r.from === variables.id)
                .map((r) => ({
                  id: r.id,
                  type: r.type,
                  relatedIssue: { id: idOf(r.to), identifier: r.to },
                })),
            ),
          },
        };
      case "TrackerInverseRelations":
        return {
          issue: {
            inverseRelations: page(
              this.relations
                .filter((r) => r.to === variables.id)
                .map((r) => ({
                  id: r.id,
                  type: r.type,
                  issue: { identifier: r.from },
                })),
            ),
          },
        };
      case "TrackerIssueId": {
        const issue = this.found(variables.id);
        return {
          issue:
            issue === null
              ? null
              : {
                  id: idOf(issue.identifier),
                  team: { id: "team-eng", key: "ENG" },
                },
        };
      }
      case "TrackerStates":
        return {
          team: {
            states: {
              pageInfo: { hasNextPage: false },
              nodes: LINEAR_STATES,
            },
          },
        };
      case "TrackerRelate": {
        const input = variables.input as {
          issueId: string;
          relatedIssueId: string;
          type: FakeRelation["type"];
        };
        const ok = this.mutation(op, variables);
        if (ok)
          this.relate(
            input.type,
            keyOf(input.issueId),
            keyOf(input.relatedIssueId),
          );
        return { issueRelationCreate: { success: ok } };
      }
      case "TrackerUnrelate": {
        const ok = this.mutation(op, variables);
        if (ok)
          this.relations = this.relations.filter((r) => r.id !== variables.id);
        return { issueRelationDelete: { success: ok } };
      }
      case "TrackerUpdate": {
        const ok = this.mutation(op, variables);
        const input = variables.input as {
          priority?: number;
          stateId?: string;
          description?: string;
        };
        const issue = this.issue(keyOf(String(variables.id)));
        if (ok) {
          if (input.priority !== undefined) issue.priority = input.priority;
          if (input.stateId !== undefined)
            issue.state =
              LINEAR_STATES.find((s) => s.id === input.stateId)?.name ??
              issue.state;
          if (input.description !== undefined)
            issue.description = this.rewriteMarkdown(input.description);
        }
        return { issueUpdate: { success: ok } };
      }
      case "TrackerComment": {
        const ok = this.mutation(op, variables);
        if (ok)
          this.comments.push({
            issue: keyOf(String(variables.issueId)),
            body: String(variables.body),
          });
        return { commentCreate: { success: ok } };
      }
      default:
        throw new Defect(`unexpected request: ${op}`);
    }
  };

  /** The operations seen so far that wrote, in order. */
  writes(): string[] {
    return this.seen
      .map((s) => s.op)
      .filter((op) =>
        [
          "TrackerRelate",
          "TrackerUnrelate",
          "TrackerUpdate",
          "TrackerComment",
        ].includes(op),
      );
  }
}
