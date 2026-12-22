// Scope: filing a Linear follow-up issue and finding it again by its hidden
// mark. The issue goes in the source issue's team, in triage or backlog,
// unassigned and with no label, and is related to the source issue before the
// filing counts as complete.
import { ProgramFailed } from "../host/process.ts";
import {
  type LinearGraphql,
  type LinearJson,
  linearEpochMs,
  linearNodes,
  linearObj,
  linearStr,
  sendLinearMutation,
  verifyLinearTeam,
} from "./linear-graphql.ts";
import { Unanswered } from "./problem.ts";
import type { ObservedWrite, Written } from "./tracker.ts";

interface LinearFollowupState {
  readonly id: string;
  readonly name: string;
  readonly type: string;
}

interface FollowupRead {
  readonly teamStates: readonly LinearFollowupState[];
}

interface LinearFollowupOptions {
  readonly organizationId: string;
  readonly graphql: LinearGraphql;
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

interface FoundFollowup {
  readonly id: string;
  readonly url: string;
  readonly revision: number;
  readonly related: boolean;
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
      nodes {
        id
        identifier
        url
        description
        updatedAt
        relations(first: 50) {
          nodes { type relatedIssue { id } }
          pageInfo { hasNextPage }
        }
        inverseRelations(first: 50) {
          nodes { type issue { id } }
          pageInfo { hasNextPage }
        }
      }
      pageInfo { hasNextPage }
    }
  }
}`;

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

const hasMorePages = (connection: unknown): boolean =>
  linearObj(linearObj(connection).pageInfo).hasNextPage === true;

/** Whether `node` has a `related` relation with `relatedIssueId` in either direction. */
function isRelatedTo(node: LinearJson, relatedIssueId: string): boolean {
  const forward = linearNodes(node.relations).some(
    (rel) =>
      linearStr(rel.type) === "related" &&
      linearStr(linearObj(rel.relatedIssue).id) === relatedIssueId,
  );
  if (forward) return true;
  const inverse = linearNodes(node.inverseRelations).some(
    (rel) =>
      linearStr(rel.type) === "related" &&
      linearStr(linearObj(rel.issue).id) === relatedIssueId,
  );
  if (inverse) return true;
  if (hasMorePages(node.relations) || hasMorePages(node.inverseRelations))
    throw new Unanswered(
      "Linear follow-up issue has more relations than one page",
    );
  return false;
}

const observedFollowup = ({
  revision,
  url,
}: Pick<FoundFollowup, "revision" | "url">): ObservedWrite => ({
  revision,
  ...(url ? { url } : {}),
});

export function linearFollowupOperations({
  organizationId,
  graphql,
  readIssue,
}: LinearFollowupOptions) {
  async function findFiled(
    teamId: string,
    relatedIssueId: string,
    mark: string,
    signal?: AbortSignal,
  ): Promise<FoundFollowup | undefined> {
    const answer = await graphql(
      FILED_QUERY,
      { team: teamId, mark },
      signal && { signal },
    );
    const { team } = verifyLinearTeam(
      answer,
      organizationId,
      teamId,
      `issues of team ${teamId}`,
    );
    const matches = linearNodes(team.issues).filter((issue) =>
      linearStr(issue.description).includes(mark),
    );
    if (matches.length === 0) {
      if (hasMorePages(team.issues))
        throw new Unanswered(
          "Linear returned more matching issues than one page",
        );
      return undefined;
    }
    const evaluated = matches.map((node) => {
      const id = linearStr(node.id);
      if (!id)
        throw new Unanswered("Linear did not report the filed follow-up issue");
      return {
        id,
        url: linearStr(node.url).trim(),
        revision: linearEpochMs(node.updatedAt),
        related: isRelatedTo(node, relatedIssueId),
      };
    });
    const related = evaluated.find((one) => one.related);
    if (related) return related;
    if (hasMorePages(team.issues))
      throw new Unanswered(
        "Linear returned more matching issues than one page",
      );
    return evaluated[0];
  }

  async function filed(
    teamId: string,
    relatedIssueId: string,
    mark: string,
    _sinceMs: number,
    signal?: AbortSignal,
  ): Promise<ObservedWrite | undefined> {
    const found = await findFiled(teamId, relatedIssueId, mark, signal);
    return found?.related ? observedFollowup(found) : undefined;
  }

  async function ensureIssue(
    teamId: string,
    relatedIssueId: string,
    title: string,
    body: string,
    mark: string,
    signal?: AbortSignal,
  ): Promise<FoundFollowup | { readonly refused: number }> {
    const existing = await findFiled(teamId, relatedIssueId, mark, signal);
    if (existing) return existing;
    const read = await readIssue(teamId, relatedIssueId, {
      openOnly: false,
      ...(signal && { signal }),
    });
    const state = resolveFollowupState(read.teamStates);
    if (!state) return { refused: 400 };
    const made = await sendLinearMutation(
      graphql,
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
    if ("refused" in made) return made;
    const issue = linearObj(made.result.issue);
    const id = linearStr(issue.id);
    const url = linearStr(issue.url).trim();
    if (!id || !url)
      throw new Unanswered("Linear did not report the filed follow-up issue");
    return {
      id,
      url,
      revision: linearEpochMs(issue.updatedAt),
      related: false,
    };
  }

  async function createFollowup(
    teamId: string,
    relatedIssueId: string,
    title: string,
    body: string,
    mark: string,
    signal?: AbortSignal,
  ): Promise<Written> {
    const target = await ensureIssue(
      teamId,
      relatedIssueId,
      title,
      body,
      mark,
      signal,
    );
    if ("refused" in target) return target;
    if (target.related) return observedFollowup(target);
    const related = await sendLinearMutation(
      graphql,
      RELATION_CREATE_MUTATION,
      {
        input: {
          issueId: relatedIssueId,
          relatedIssueId: target.id,
          type: "related",
        },
      },
      "issueRelationCreate",
      signal,
    );
    if ("refused" in related) {
      const rechecked = await findFiled(teamId, relatedIssueId, mark, signal);
      if (rechecked?.related) return observedFollowup(rechecked);
      throw new ProgramFailed(
        `Linear refused to relate the filed follow-up (status ${related.refused})`,
      );
    }
    return observedFollowup(target);
  }

  return { filed, createFollowup };
}
