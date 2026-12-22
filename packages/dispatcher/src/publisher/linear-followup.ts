// Scope: filing a Linear follow-up issue and finding it again by its hidden
// mark. The issue goes in the source issue's team, in triage or backlog,
// unassigned and with no label, and is related to the source issue.
import { ProgramFailed } from "../host/process.ts";
import { Unanswered } from "./problem.ts";
import type { ObservedWrite, Written } from "./tracker.ts";

type Json = Readonly<Record<string, unknown>>;

interface LinearFollowupState {
  readonly id: string;
  readonly name: string;
  readonly type: string;
}

interface FollowupRead {
  readonly teamStates: readonly LinearFollowupState[];
}

type Graphql = (
  query: string,
  variables: Record<string, unknown>,
  limits?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
) => Promise<{
  readonly status: number;
  readonly data?: Json;
  readonly hasErrors: boolean;
}>;

interface LinearFollowupOptions {
  readonly organizationId: string;
  readonly graphql: Graphql;
  readonly readIssue: (
    teamId: string,
    itemId: string,
    options: {
      readonly openOnly: boolean;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    },
  ) => Promise<FollowupRead>;
}

const ISSUE_CREATE_MUTATION = `mutation JigLinearCreateFollowup($input: IssueCreateInput!) {
  issueCreate(input: $input) {
    success
    issue { id identifier url updatedAt }
  }
}`;

const RELATION_CREATE_MUTATION = `mutation JigLinearRelate($input: IssueRelationCreateInput!) {
  issueRelationCreate(input: $input) { success }
}`;

const FILED_QUERY = `query JigHostLinearFiled($team: String!, $mark: String!) {
  organization { id }
  team(id: $team) {
    id
    issues(first: 50, includeArchived: true, filter: { description: { containsIgnoreCase: $mark } }) {
      nodes { id identifier url description updatedAt }
      pageInfo { hasNextPage }
    }
  }
}`;

const obj = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};
const nodesOf = (value: unknown): readonly Json[] => {
  const nodes = obj(value).nodes;
  return Array.isArray(nodes) ? nodes.map(obj) : [];
};
const str = (value: unknown): string =>
  typeof value === "string" ? value : "";

function epochMs(value: unknown): number {
  try {
    return Temporal.Instant.from(str(value)).epochMilliseconds;
  } catch {
    throw new Unanswered("Linear did not report a valid timestamp");
  }
}

/** The workflow state for a filed follow-up: triage when the team has it,
 * otherwise backlog. */
function resolveFollowupState(
  states: readonly LinearFollowupState[],
): LinearFollowupState | undefined {
  return (
    states.find((state) => state.type === "triage") ??
    states.find((state) => state.type === "backlog")
  );
}

export function linearFollowupOperations({
  organizationId,
  graphql,
  readIssue,
}: LinearFollowupOptions) {
  async function sendMutation(
    query: string,
    variables: Record<string, unknown>,
    field: "issueCreate" | "issueRelationCreate",
    signal?: AbortSignal,
  ): Promise<{ readonly refused: number } | { readonly result: Json }> {
    if (signal?.aborted)
      throw new ProgramFailed("Stopped before the Linear write");
    const answer = await graphql(query, variables);
    if (answer.status >= 400 && answer.status < 500 && answer.status !== 408)
      return { refused: answer.status };
    if (answer.status !== 200 || answer.hasErrors || !answer.data)
      throw new Unanswered(
        `Linear mutation answer was ambiguous (status ${answer.status})`,
      );
    const result = obj(answer.data[field]);
    if (result.success === false) return { refused: 400 };
    if (result.success !== true)
      throw new Unanswered("Linear mutation did not confirm success");
    return { result };
  }

  async function filed(
    teamId: string,
    mark: string,
    _sinceMs: number,
    signal?: AbortSignal,
  ): Promise<ObservedWrite | undefined> {
    const answer = await graphql(
      FILED_QUERY,
      { team: teamId, mark },
      signal && { signal },
    );
    if (answer.status !== 200 || answer.hasErrors || !answer.data)
      throw new ProgramFailed(
        `Linear refused to read issues of team ${teamId} (status ${answer.status})`,
      );
    if (str(obj(answer.data.organization).id) !== organizationId)
      throw new ProgramFailed(
        "The Linear token belongs to another organization",
      );
    const team = obj(answer.data.team);
    if (str(team.id) !== teamId)
      throw new ProgramFailed(
        `Linear team ${teamId} is not visible in organization ${organizationId}`,
      );
    const node = nodesOf(team.issues).find((issue) =>
      str(issue.description).includes(mark),
    );
    if (!node) return undefined;
    const url = str(node.url).trim();
    return {
      revision: epochMs(node.updatedAt),
      ...(url ? { url } : {}),
    };
  }

  async function createFollowup(
    teamId: string,
    relatedIssueId: string,
    title: string,
    body: string,
    signal?: AbortSignal,
  ): Promise<Written> {
    const read = await readIssue(teamId, relatedIssueId, {
      openOnly: false,
      ...(signal && { signal }),
    });
    const state = resolveFollowupState(read.teamStates);
    if (!state) return { refused: 400 };
    const made = await sendMutation(
      ISSUE_CREATE_MUTATION,
      {
        input: {
          teamId,
          title,
          description: body,
          stateId: state.id,
          assigneeId: null,
        },
      },
      "issueCreate",
      signal,
    );
    if ("refused" in made) return { refused: made.refused };
    const issue = obj(made.result.issue);
    const id = str(issue.id);
    const url = str(issue.url).trim();
    if (!id || !url)
      throw new Unanswered("Linear did not report the filed follow-up issue");
    const related = await sendMutation(
      RELATION_CREATE_MUTATION,
      {
        input: {
          issueId: relatedIssueId,
          relatedIssueId: id,
          type: "related",
        },
      },
      "issueRelationCreate",
      signal,
    );
    if ("refused" in related)
      throw new ProgramFailed(
        `Linear refused to relate the filed follow-up (status ${related.refused})`,
      );
    return { revision: epochMs(issue.updatedAt), url };
  }

  return { filed, createFollowup };
}
