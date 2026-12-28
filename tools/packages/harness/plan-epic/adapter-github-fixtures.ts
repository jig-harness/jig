/**
 * A small GitHub repository kept in memory, and a GraphQL transport that
 * answers each of the real adapter's operations from it in GitHub's response
 * shape (the `TrackerIssue`, `TrackerChildren`, `TrackerIssues`,
 * `TrackerComments` and `TrackerLabels` reads, those that take many issues
 * under an alias each, and the mutations the planner's
 * writes send). A write changes the repository, so the planner's read-backs and
 * its residue read see what the run wrote.
 */

import {
  type Call,
  conn,
  gitHub,
  issueNode,
  JIG_TAXONOMY,
} from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";
import type { Tracker } from "../../../../plugin/shared/tracker/port.ts";
import {
  type ReadContext,
  snapshotSettings,
} from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { Defect } from "../../../../plugin/shared/outcome.ts";

/** One issue of the repository. */
export interface RepoIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  open: boolean;
  /** GitHub's close reason when closed. */
  reason: "COMPLETED" | "NOT_PLANNED" | "DUPLICATE" | null;
  parent: number | null;
  /** Numbers that block this issue. */
  blockedBy: number[];
  duplicateOf: number | null;
  comments: string[];
}

const REPO = { nameWithOwner: "acme/app" };
const ref = (n: number) => ({ number: n, repository: REPO });

/** The labels every repository of the fixture has: states, priorities, sizes. */
const BASE_LABELS = [
  "epic",
  "Ops Pending",
  "In Progress",
  "priority: urgent",
  "priority: high",
  "priority: medium",
  "priority: low",
  ...JIG_TAXONOMY.sizes,
  ...JIG_TAXONOMY.types,
];

export function repoIssue(
  number: number,
  over: Partial<RepoIssue> = {},
): RepoIssue {
  return {
    number,
    title: `Issue ${number}`,
    body: "",
    labels: [],
    open: true,
    reason: null,
    parent: null,
    blockedBy: [],
    duplicateOf: null,
    comments: [],
    ...over,
  };
}

export class GitHubRepo {
  readonly issues = new Map<number, RepoIssue>();
  readonly labels = new Set<string>(BASE_LABELS);
  /** What the repository does to Markdown it saves. */
  rewriteMarkdown: (text: string) => string = (text) => text;

  constructor(issues: RepoIssue[]) {
    for (const issue of issues) this.issues.set(issue.number, issue);
  }

  get(number: number): RepoIssue {
    const issue = this.issues.get(number);
    if (issue === undefined) throw new Defect(`fixture: no issue #${number}`);
    return issue;
  }

  private numberOfNode(id: unknown): number {
    const m = /^I_(\d+)$/.exec(String(id));
    if (m === null) throw new Defect(`fixture: not an issue node id: ${id}`);
    return Number(m[1]);
  }

  private base(issue: RepoIssue): Record<string, unknown> {
    return issueNode({
      number: issue.number,
      title: issue.title,
      body: issue.body,
      labels: issue.labels,
      state: issue.open ? "OPEN" : "CLOSED",
      stateReason: issue.reason,
      closedAt: issue.open ? null : "2026-01-05T00:00:00Z",
      parent: issue.parent,
    });
  }

  /** An issue with every nested list the adapter's reads ask for. */
  private full(issue: RepoIssue): Record<string, unknown> {
    const kids = [...this.issues.values()].filter(
      (i) => i.parent === issue.number,
    );
    const blocking = [...this.issues.values()].filter((i) =>
      i.blockedBy.includes(issue.number),
    );
    const duplicates = [...this.issues.values()].filter(
      (i) => i.duplicateOf === issue.number,
    );
    return issueNode({
      number: issue.number,
      title: issue.title,
      body: issue.body,
      labels: issue.labels,
      state: issue.open ? "OPEN" : "CLOSED",
      stateReason: issue.reason,
      closedAt: issue.open ? null : "2026-01-05T00:00:00Z",
      parent: issue.parent,
      extra: {
        subIssues: conn(kids.map((k) => this.base(k))),
        blockedBy: conn(issue.blockedBy.map(ref)),
        blocking: conn(blocking.map((b) => ref(b.number))),
        relatesTo: conn([]),
        duplicateOf: issue.duplicateOf === null ? null : ref(issue.duplicateOf),
        timelineItems: conn(
          duplicates.map((d) => ({
            canonical: ref(issue.number),
            duplicate: { ...ref(d.number), duplicateOf: ref(issue.number) },
          })),
        ),
        comments: conn(issue.comments.map((body) => ({ body }))),
        issueType: null,
      },
    });
  }

  /** Many issues in one answer, each repository under the alias its variables number. */
  private aliased(variables: Record<string, unknown>): unknown {
    const data: Record<string, unknown> = {};
    for (let i = 0; `number${i}` in variables; i++) {
      const issue = this.issues.get(Number(variables[`number${i}`]));
      data[`i${i}`] = { issue: issue === undefined ? null : this.full(issue) };
    }
    return data;
  }

  /** The answer to one GraphQL operation, or an `Error` for an operation the fixture does not know. */
  answer = (call: Call): unknown => {
    const v = call.variables;
    switch (call.op) {
      case "TrackerRepository":
        return { repository: { id: "R_1" } };
      case "TrackerIssue": {
        const issue = this.issues.get(Number(v.number));
        return {
          repository: { issue: issue === undefined ? null : this.full(issue) },
        };
      }
      case "TrackerEpicOutlines":
      case "TrackerRelatedIssues":
        return this.aliased(v);
      case "TrackerChildren": {
        const kids = [...this.issues.values()].filter(
          (i) => i.parent === Number(v.number),
        );
        return {
          repository: {
            issue: { subIssues: conn(kids.map((k) => this.base(k))) },
          },
        };
      }
      case "TrackerComments": {
        const issue = this.get(Number(v.number));
        return {
          repository: {
            issue: {
              id: `I_${issue.number}`,
              comments: conn(
                issue.comments.map((body, i) => ({
                  id: `IC_${issue.number}_${i}`,
                  url: `https://github.com/acme/app/issues/${issue.number}#c${i}`,
                  body,
                  createdAt: `2026-01-0${(i % 8) + 1}T00:00:00Z`,
                  lastEditedAt: null,
                  authorAssociation: "OWNER",
                  viewerDidAuthor: true,
                  author: { login: "planner", id: "U_1" },
                })),
              ),
            },
          },
        };
      }
      case "TrackerIssues": {
        const filter = (v.filterBy ?? {}) as { labels?: string[] };
        const states = (v.states ?? null) as string[] | null;
        const found = [...this.issues.values()].filter(
          (i) =>
            (states === null || states.includes(i.open ? "OPEN" : "CLOSED")) &&
            (filter.labels === undefined ||
              filter.labels.every((l) => i.labels.includes(l))),
        );
        return { repository: { issues: conn(found.map((i) => this.full(i))) } };
      }
      case "TrackerLabels":
        return {
          repository: {
            labels: conn(
              [...this.labels].map((name) => ({
                id: `LA_${Buffer.from(name).toString("base64url")}`,
                name,
              })),
            ),
          },
        };
      case "TrackerAddBlockedBy": {
        const blocked = this.get(this.numberOfNode(v.issueId));
        const blocker = this.numberOfNode(v.blockingIssueId);
        if (!blocked.blockedBy.includes(blocker))
          blocked.blockedBy.push(blocker);
        return { addBlockedBy: { issue: { id: v.issueId } } };
      }
      case "TrackerRemoveBlockedBy": {
        const blocked = this.get(this.numberOfNode(v.issueId));
        const blocker = this.numberOfNode(v.blockingIssueId);
        blocked.blockedBy = blocked.blockedBy.filter((n) => n !== blocker);
        return { removeBlockedBy: { issue: { id: v.issueId } } };
      }
      case "TrackerAddLabels":
      case "TrackerRemoveLabels": {
        const issue = this.get(this.numberOfNode(v.id));
        const names = (v.labelIds as string[]).map((id) =>
          Buffer.from(id.slice(3), "base64url").toString("utf8"),
        );
        issue.labels =
          call.op === "TrackerAddLabels"
            ? [...new Set([...issue.labels, ...names])]
            : issue.labels.filter((l) => !names.includes(l));
        return { clientMutationId: null };
      }
      case "TrackerUpdate": {
        const input = v.input as { id: string; body?: string; title?: string };
        const issue = this.get(this.numberOfNode(input.id));
        if (input.body !== undefined)
          issue.body = this.rewriteMarkdown(input.body);
        if (input.title !== undefined) issue.title = input.title;
        return { updateIssue: { issue: { id: input.id } } };
      }
      case "TrackerComment": {
        this.get(this.numberOfNode(v.subjectId)).comments.push(String(v.body));
        return { addComment: { clientMutationId: null } };
      }
      case "TrackerClose": {
        const issue = this.get(this.numberOfNode(v.issueId));
        issue.open = false;
        issue.reason = (v.stateReason as RepoIssue["reason"]) ?? "COMPLETED";
        if (v.duplicateIssueId !== null && v.duplicateIssueId !== undefined)
          issue.duplicateOf = this.numberOfNode(v.duplicateIssueId);
        return { closeIssue: { issue: { id: v.issueId } } };
      }
      case "TrackerReopen": {
        const issue = this.get(this.numberOfNode(v.issueId));
        issue.open = true;
        issue.reason = null;
        return { reopenIssue: { issue: { id: v.issueId } } };
      }
      default:
        return new Error(`fixture: unexpected GitHub operation ${call.op}`);
    }
  };
}

/** The real GitHub adapter over the in-memory repository, with the planner's read context. */
export function githubOverRepo(repo: GitHubRepo): {
  tracker: Tracker;
  calls: Call[];
  ctx: ReadContext;
} {
  const { t, calls } = gitHub((call) => repo.answer(call), {
    taxonomy: JIG_TAXONOMY,
  });
  const ctx: ReadContext = {
    settings: snapshotSettings(
      t,
      { epic: "epic", hitl: "hitl", manualOps: "manual-ops" },
      "execution-plan-v1",
    ),
  };
  return { tracker: t, calls, ctx };
}
