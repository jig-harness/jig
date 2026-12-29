/**
 * An in-memory tracker for the planner's tests: the subset of the tracker
 * port `/jig:plan-epic` calls (`PlanTracker`), over a table of issues, their
 * `blocks`, `duplicate` and `related` relations and their comments. Every
 * write is recorded in `writes`; a test can fail any operation by name
 * through `failOn`, and a tracker that rewrites Markdown on save is simulated
 * through `rewriteMarkdown`.
 */

import type {
  CanonicalState,
  IssueComments,
  IssueRelation,
  IssueSummary,
  PoolIssue,
  RelationType,
  UnrelateType,
} from "../../../../plugin/shared/tracker/port.ts";
import type {
  Issue,
  IssuePatch,
  NewIssue,
} from "../../../../plugin/shared/tracker/port.ts";
import type { PlanTracker } from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { Defect } from "../../../../plugin/shared/outcome.ts";
import { isoFromMs, parseMs } from "../../../../plugin/shared/time.ts";

const COMMENT_EPOCH_MS = parseMs("2026-12-01T00:00:00.000Z");

export interface MemIssue {
  identifier: string;
  title: string;
  description: string;
  /** 0 = none, then 1 (urgent) to 4 (low). */
  priority: number;
  size: string | null;
  labels: string[];
  state: { name: string; type: string };
  url: string | null;
  assignee: string | null;
  parent: string | null;
  isEpic: boolean;
  /** The type facet. */
  type: string | null;
}

const STATES: Record<CanonicalState, { name: string; type: string }> = {
  triage: { name: "Triage", type: "triage" },
  backlog: { name: "Backlog", type: "backlog" },
  todo: { name: "Todo", type: "unstarted" },
  in_progress: { name: "In Progress", type: "started" },
  pr_open: { name: "In Review", type: "started" },
  blocked: { name: "Blocked", type: "started" },
  in_review: { name: "Merged", type: "started" },
  ops_pending: { name: "Ops Pending", type: "started" },
  done: { name: "Done", type: "completed" },
  canceled: { name: "Canceled", type: "canceled" },
  duplicate: { name: "Duplicate", type: "duplicate" },
};

/** The state a canonical name stands for in this tracker. */
export const memoryState = (state: CanonicalState) => STATES[state];

export function memoryIssue(
  identifier: string,
  over: Partial<MemIssue> = {},
): MemIssue {
  return {
    identifier,
    title: `Title ${identifier}`,
    description: "",
    priority: 3,
    size: "small",
    labels: [],
    state: STATES.todo,
    url: `https://tracker.example/${identifier.replace("#", "issues/")}`,
    assignee: null,
    parent: null,
    isEpic: false,
    type: null,
    ...over,
  };
}

export class MemoryTracker implements PlanTracker {
  adapter = "linear";
  team = "ENG";
  readonly issues = new Map<string, MemIssue>();
  /** `[from, to]`: `from` blocks `to`. */
  blocks: Array<[string, string]> = [];
  /** `[duplicate, of]`. */
  duplicates: Array<[string, string]> = [];
  related: Array<[string, string]> = [];
  readonly comments = new Map<string, string[]>();
  /** Comments another author wrote, which the tracker reads as an untrusted non-writer. */
  readonly foreignComments = new Map<string, string[]>();
  /** Every write, in order, as `operation key …`. */
  readonly writes: string[] = [];
  /** Every read, in order. */
  readonly reads: string[] = [];
  /** Throws for an operation name (`relate`, `unrelate`, `updateIssue`, `transition`, `postComment`, `listRelations`, …) when it answers with an error. */
  failOn: (operation: string, args: string) => Error | undefined = () =>
    undefined;
  /** What the tracker does to Markdown it saves. */
  rewriteMarkdown: (text: string) => string = (text) => text;
  /** Absent `poolIssues` makes the planner read one key at a time. */
  poolIssues?: NonNullable<PlanTracker["poolIssues"]>;
  /** Absent, as `relatedIssues` is, a sweep reads one key at a time. */
  epicOutlines?: NonNullable<PlanTracker["epicOutlines"]>;
  relatedIssues?: NonNullable<PlanTracker["relatedIssues"]>;

  constructor(issues: MemIssue[] = []) {
    for (const issue of issues) this.issues.set(issue.identifier, issue);
  }

  add(issue: MemIssue): this {
    this.issues.set(issue.identifier, issue);
    return this;
  }

  block(from: string, to: string): this {
    this.blocks.push([from, to]);
    return this;
  }

  issue(key: string): MemIssue {
    const found = this.issues.get(key);
    if (found === undefined) throw new Defect(`fixture: no issue ${key}`);
    return found;
  }

  commentsOn(key: string): string[] {
    return this.comments.get(key) ?? [];
  }

  private guard(operation: string, args: string, write: boolean): void {
    const failure = this.failOn(operation, args);
    if (failure !== undefined) throw failure;
    (write ? this.writes : this.reads).push(`${operation} ${args}`);
  }

  stateName(state: CanonicalState): never {
    // Typed as the port's overloaded function; the planner asks for the four
    // required states only.
    return STATES[state].name as never;
  }

  async reach(): Promise<void> {
    this.guard("reach", "", false);
  }

  private childrenOf(key: string): MemIssue[] {
    return [...this.issues.values()].filter((i) => i.parent === key);
  }

  private full(issue: MemIssue): Issue {
    return {
      id: issue.identifier,
      identifier: issue.identifier,
      title: issue.title,
      description: issue.description,
      url: issue.url,
      state: issue.state,
      labels: issue.labels,
      nativeType: null,
      isEpic: issue.isEpic,
      parent:
        issue.parent === null
          ? null
          : {
              identifier: issue.parent,
              title: this.issues.get(issue.parent)?.title ?? "",
            },
      children: this.childrenOf(issue.identifier).map(
        (c): IssueSummary => ({
          identifier: c.identifier,
          title: c.title,
          state: c.state,
          labels: c.labels,
        }),
      ),
      assignee: issue.assignee,
      project: null,
      type: issue.type,
      priority: issue.priority,
      size: issue.size,
    };
  }

  async getIssue(key: string): Promise<Issue | null> {
    this.guard("getIssue", key, false);
    const issue = this.issues.get(key);
    return issue === undefined ? null : this.full(issue);
  }

  async listChildren(key: string): Promise<IssueSummary[]> {
    this.guard("listChildren", key, false);
    return this.childrenOf(key).map((c) => ({
      identifier: c.identifier,
      title: c.title,
      state: c.state,
      labels: c.labels,
    }));
  }

  private pool(issue: MemIssue): PoolIssue {
    return {
      identifier: issue.identifier,
      title: issue.title,
      url: issue.url,
      priority: issue.priority,
      type: null,
      size: issue.size,
      createdAt: "2026-01-01T00:00:00.000Z",
      state: { ...issue.state, id: `s-${issue.state.name}` },
      assignee:
        issue.assignee === null
          ? null
          : { id: issue.assignee, name: issue.assignee },
      labels: issue.labels,
      isEpic: issue.isEpic,
      hasOpenChildren: this.childrenOf(issue.identifier).some(
        (c) => c.state.type !== "completed" && c.state.type !== "canceled",
      ),
      hasChildren: this.childrenOf(issue.identifier).length > 0,
      truncated: [],
    };
  }

  async poolIssue(key: string): Promise<PoolIssue | null> {
    this.guard("poolIssue", key, false);
    const issue = this.issues.get(key);
    return issue === undefined ? null : this.pool(issue);
  }

  async openIssues(query: { withSomeOf: string[][] }): Promise<PoolIssue[]> {
    this.guard("openIssues", JSON.stringify(query), false);
    const labels = query.withSomeOf.flat();
    return [...this.issues.values()]
      .filter(
        (i) =>
          i.state.type !== "completed" &&
          i.state.type !== "canceled" &&
          i.state.type !== "duplicate" &&
          i.labels.some((l) => labels.includes(l)),
      )
      .map((i) => this.pool(i));
  }

  async listLabels(): Promise<Array<{ name: string; group: string | null }>> {
    this.guard("listLabels", "", false);
    return [...new Set([...this.issues.values()].flatMap((i) => i.labels))].map(
      (name) => ({ name, group: null }),
    );
  }

  async issueComments(key: string): Promise<IssueComments> {
    this.guard("issueComments", key, false);
    return {
      uuid: key,
      comments: [
        ...this.commentsOn(key).map((body, i) => ({
          body,
          trusted: true,
          self: true,
          createdAt: isoFromMs(COMMENT_EPOCH_MS + i * 1000),
        })),
        ...(this.foreignComments.get(key) ?? []).map((body, i) => ({
          body,
          trusted: false,
          createdAt: isoFromMs(COMMENT_EPOCH_MS + i * 1000),
        })),
      ],
    };
  }

  async listRelations(key: string): Promise<IssueRelation[]> {
    this.guard("listRelations", key, false);
    return [
      ...this.blocks
        .filter(([from]) => from === key)
        .map(([, to]): IssueRelation => ({ type: "blocks", issue: to })),
      ...this.blocks
        .filter(([, to]) => to === key)
        .map(([from]): IssueRelation => ({ type: "blocked_by", issue: from })),
      ...this.duplicates
        .filter(([dup]) => dup === key)
        .map(([, of]): IssueRelation => ({ type: "duplicate", issue: of })),
      ...this.duplicates
        .filter(([, of]) => of === key)
        .map(([dup]): IssueRelation => ({ type: "duplicated_by", issue: dup })),
      ...this.related
        .filter(([a, b]) => a === key || b === key)
        .map(
          ([a, b]): IssueRelation => ({
            type: "related",
            issue: a === key ? b : a,
          }),
        ),
    ];
  }

  async relate(key: string, type: RelationType, target: string): Promise<void> {
    this.guard("relate", `${key} ${type} ${target}`, true);
    this.issue(key);
    this.issue(target);
    if (type === "blocks") this.blocks.push([key, target]);
    else if (type === "duplicate") this.duplicates.push([key, target]);
    else this.related.push([key, target]);
  }

  async unrelate(
    key: string,
    type: UnrelateType,
    target: string,
  ): Promise<boolean> {
    this.guard("unrelate", `${key} ${type} ${target}`, true);
    const before = this.blocks.length;
    this.blocks = this.blocks.filter(([f, t]) => !(f === key && t === target));
    return this.blocks.length < before;
  }

  async transition(key: string, state: CanonicalState): Promise<void> {
    this.guard("transition", `${key} ${state}`, true);
    this.issue(key).state = STATES[state];
  }

  async createIssue(
    spec: NewIssue,
  ): Promise<{ identifier: string; url: string | null }> {
    this.guard("createIssue", spec.title, true);
    const identifier = `ENG-${100 + this.issues.size}`;
    this.add(
      memoryIssue(identifier, {
        title: spec.title,
        description: spec.description,
        labels: spec.labels,
        isEpic: spec.labels.includes("epic"),
        type: spec.type ?? null,
        parent: spec.parent ?? null,
        priority: spec.priority ?? 0,
      }),
    );
    return { identifier, url: this.issue(identifier).url };
  }

  async searchIssues(text: string): Promise<IssueSummary[]> {
    this.guard("searchIssues", text, false);
    return [...this.issues.values()]
      .filter((i) => `${i.title}\n${i.description}`.includes(text))
      .map((c) => ({
        identifier: c.identifier,
        title: c.title,
        state: c.state,
        labels: c.labels,
      }));
  }

  async updateIssue(key: string, patch: IssuePatch): Promise<void> {
    this.guard("updateIssue", `${key} ${Object.keys(patch).join(",")}`, true);
    const issue = this.issue(key);
    if (patch.parent !== undefined) issue.parent = patch.parent;
    if (patch.priority !== undefined) issue.priority = patch.priority;
    if (patch.description !== undefined)
      issue.description = this.rewriteMarkdown(patch.description);
  }

  async postComment(key: string, body: string): Promise<void> {
    this.guard("postComment", key, true);
    this.comments.set(key, [...this.commentsOn(key), body]);
  }
}
