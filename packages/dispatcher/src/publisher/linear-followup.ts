// Scope: filing a Linear follow-up issue and finding it again by a stable
// merge-derived ID or its hidden mark, among those that this account created.
// The issue goes in the source issue's team, in triage or backlog, unassigned
// and with no label, and is related to the source issue before the filing
// counts as complete.
import { ProgramFailed } from "../host/process.ts";
import {
  type LinearGraphql,
  type LinearJson,
  linearEpochMs,
  linearNodes,
  linearObj,
  linearRecordId,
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
  readonly title: string;
  readonly description: string;
}

const FOLLOWUP_MARK_PREFIX = /^<!-- jig:followup ([0-9a-z]+) (?!->|-->)/;

/** Normalize a full title-specific filing mark to the merge's shared prefix. */
function followupSearchMark(mark: string): string {
  const key = FOLLOWUP_MARK_PREFIX.exec(mark)?.[1];
  return key ? `<!-- jig:followup ${key} ` : mark;
}

/** Deterministic UUID for the single follow-up issue of a merge. */
const followupIssueId = (searchMark: string): string =>
  linearRecordId(`followup-issue:${searchMark}`);

/** Match a follow-up filing mark for the same merge, never a comment mark. */
function matchesFollowupMark(description: string, mark: string): boolean {
  const key = FOLLOWUP_MARK_PREFIX.exec(mark)?.[1];
  if (!key) return description.includes(mark);
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`<!-- jig:followup ${escaped} [0-9a-z]+ -->`).test(
    description,
  );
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

const FILED_ISSUE_FIELDS = `id
  identifier
  title
  url
  description
  updatedAt
  creator { id }
  relations(first: 50) {
    nodes { type relatedIssue { id } }
    pageInfo { hasNextPage }
  }
  inverseRelations(first: 50) {
    nodes { type issue { id } }
    pageInfo { hasNextPage }
  }`;

/** Linear refuses a query above 10,000 complexity points. It counts 0.1 for a
 * property and 1 for an object, and multiplies what a connection holds by its
 * page size (https://linear.app/developers/rate-limiting#understanding-query-complexity).
 * Two pages of 50 relations make up nearly all of what an issue costs here.
 * With this page and the issue read by ID, a generous count of the query stays
 * near 4,000 points, and a test holds it below 5,000. Only filings of one merge
 * carry its mark, and a further page fails closed. */
const MARK_PAGE = 10;

const FILED_QUERY = `query JigHostLinearFiled($team: String!, $id: ID!, $mark: String!) {
  organization { id }
  viewer { id }
  team(id: $team) {
    id
    byId: issues(first: 1, includeArchived: true, filter: { id: { eq: $id } }) {
      nodes { ${FILED_ISSUE_FIELDS} }
    }
    byMark: issues(first: ${MARK_PAGE}, includeArchived: true, filter: { description: { containsIgnoreCase: $mark } }) {
      nodes { ${FILED_ISSUE_FIELDS} }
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
  title,
  description,
}: FoundFollowup): ObservedWrite => ({
  revision,
  filed: { title, body: description },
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
    const searchMark = followupSearchMark(mark);
    const issueId = followupIssueId(searchMark);
    const answer = await graphql(
      FILED_QUERY,
      { team: teamId, id: issueId, mark: searchMark },
      signal && { signal },
    );
    const { team, viewer } = verifyLinearTeam(
      answer,
      organizationId,
      teamId,
      `issues of team ${teamId}`,
    );
    const viewerId = linearStr(viewer.id);
    if (!viewerId)
      throw new Unanswered("Linear did not say whose token this host has");
    // Anybody who has read the mark can copy it, and make an issue with the ID.
    const isOwn = ({ creator }: LinearJson) =>
      linearStr(linearObj(creator).id) === viewerId;
    const byId = linearNodes(team.byId).filter(
      (node) => linearStr(node.id) === issueId && isOwn(node),
    );
    const seen = new Set(byId.map((node) => linearStr(node.id)));
    const byMark = linearNodes(team.byMark).filter((node) => {
      const id = linearStr(node.id);
      return (
        (!id || !seen.has(id)) &&
        isOwn(node) &&
        matchesFollowupMark(linearStr(node.description), mark)
      );
    });
    const matches = [...byId, ...byMark];
    if (matches.length === 0) {
      if (hasMorePages(team.byMark))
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
        title: linearStr(node.title),
        description: linearStr(node.description),
      };
    });
    const related = evaluated.find((one) => one.related);
    if (related) return related;
    if (hasMorePages(team.byMark))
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

  async function incompleteFiling(
    teamId: string,
    relatedIssueId: string,
    mark: string,
    signal?: AbortSignal,
  ): Promise<
    { readonly title: string; readonly description: string } | undefined
  > {
    const found = await findFiled(teamId, relatedIssueId, mark, signal);
    return found && !found.related
      ? { title: found.title, description: found.description }
      : undefined;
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
    const issueId = followupIssueId(followupSearchMark(mark));
    const made = await sendLinearMutation(
      graphql,
      ISSUE_CREATE_MUTATION,
      {
        input: {
          id: issueId,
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
    if ("refused" in made) {
      const rechecked = await findFiled(teamId, relatedIssueId, mark, signal);
      if (rechecked) return rechecked;
      return made;
    }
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
      title,
      description: body,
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
    return await relate(teamId, relatedIssueId, target, mark, signal);
  }

  /** Relate a filing that an earlier follow-up left without its relation. An
   * issue that is gone by now is not filed again. */
  async function relateFollowup(
    teamId: string,
    relatedIssueId: string,
    mark: string,
    signal?: AbortSignal,
  ): Promise<Written> {
    const target = await findFiled(teamId, relatedIssueId, mark, signal);
    if (!target) return { refused: 404 };
    return await relate(teamId, relatedIssueId, target, mark, signal);
  }

  async function relate(
    teamId: string,
    relatedIssueId: string,
    target: FoundFollowup,
    mark: string,
    signal?: AbortSignal,
  ): Promise<Written> {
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

  return { filed, incompleteFiling, createFollowup, relateFollowup };
}
