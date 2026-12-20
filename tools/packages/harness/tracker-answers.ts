// Scope: what GitHub's GraphQL API answers the tracker scripts that write, for
// tests that run such a script as a program of its own: the planner's fake
// repository, with the reads of a hand-off and of an epic's acceptance.
import { decodeJson, isRecord } from "../../../plugin/shared/guards.ts";
import { GitHubRepo, repoIssue } from "./plan-epic/adapter-github-fixtures.ts";

export const SIZES = ["xs", "small", "medium", "large", "xl"];
/** A label taxonomy with the sizes and types the issues carry. */
export const TAXONOMY = JSON.stringify({
  version: 1,
  types: ["bug", "feature", "docs", "chore", "infra"].map((id) => ({ id })),
  statuses: [{ id: "todo" }],
  groups: [
    {
      id: "size",
      labels: SIZES.map((id) => ({ id })),
    },
  ],
  categories: [],
  flags: [],
});

export interface Asked {
  readonly op: string;
  readonly query: string;
  readonly variables: Record<string, unknown>;
}
const PLANNER = { id: "U_1", login: "planner" };

const isRequest = (value: unknown): value is Omit<Asked, "op"> =>
  isRecord(value) &&
  typeof value.query === "string" &&
  isRecord(value.variables);

/** The operation in a request's body, by its name. */
export function asked(body: string): Asked {
  const { query, variables } = decodeJson(body, isRequest, "the request");
  const op = /\b(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
  return { op, query, variables };
}

/** What `repo` answers, with the reads of a hand-off and of an epic's acceptance beside the planner's. */
export function answering(repo: GitHubRepo): (asked: Asked) => unknown {
  let assignees: unknown[] = [];
  const read = (number: unknown) =>
    (
      repo.answer({
        op: "TrackerIssue",
        variables: { number },
      } as never) as { repository: { issue: Record<string, unknown> } }
    ).repository.issue;
  /** An issue whose parent is read in full, as the ancestors of one are. */
  const issue = (number: unknown) => {
    const parent = read(number).parent as { number: number } | null;
    return {
      ...read(number),
      parent: parent === null ? null : read(parent.number),
    };
  };
  return ({ op, query, variables }) => {
    switch (op) {
      case "TrackerUser":
        return { user: PLANNER };
      case "TrackerAssignees":
        return {
          repository: {
            issue: {
              id: `I_${variables.number}`,
              assignees: { totalCount: assignees.length, nodes: assignees },
            },
          },
        };
      case "TrackerAddAssignee":
      case "TrackerAssign":
        assignees = [PLANNER];
        return { updateIssue: { issue: { id: "I_1" } } };
      case "TrackerAssignedBy":
        return {
          repository: {
            issue: {
              assignees: { nodes: assignees },
              timelineItems: {
                pageInfo: { hasPreviousPage: false },
                nodes: [
                  {
                    createdAt: "2026-01-01T00:00:00Z",
                    actor: PLANNER,
                    assignee: PLANNER,
                  },
                ],
              },
            },
          },
        };
      case "TrackerCollaborator":
        return {
          repository: {
            collaborators: {
              pageInfo: { hasNextPage: false },
              edges: [{ permission: "WRITE", node: PLANNER }],
            },
          },
        };
      case "TrackerIssuesByNumber":
        return {
          repository: Object.fromEntries(
            [...query.matchAll(/\b(i(\d+)): issue\(/g)].map(
              ([, name = "", number]) => [name, issue(number)],
            ),
          ),
        };
      default:
        return repo.answer({ op, query, variables } as never);
    }
  };
}

/** Three issues, the second filed with no type. */
export function filed(): GitHubRepo {
  const complete = ["bug", "small", "priority: high"];
  const repo = new GitHubRepo([
    repoIssue(1, { labels: complete }),
    repoIssue(2, { labels: complete.slice(1) }),
    repoIssue(3, { labels: complete }),
  ]);
  repo.labels.add("Triage");
  return repo;
}
