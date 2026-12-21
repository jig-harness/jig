// Scope: the trusted Linear reader (OP-SRC-04). An issue is asked for through
// its team, so one answer shows whether the team is visible and whether the
// issue is in it.
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import { trackerPartition } from "../storage/records.ts";
import type { CoverageGapReason } from "../storage/source-model.ts";
import type { ListedIssues } from "./github-reader.ts";
import { answerErrors, nextCursor } from "./graphql.ts";
import { type LinkedForge, linearFacts, linearLabels } from "./linear-facts.ts";
import {
  type GovernedSource,
  type InventoryAnswer,
  type PageReader,
  type ReadOutcome,
  type SourceAnswer,
  type SourcePage,
  type SourceReader,
  startRead,
  type TargetAnswer,
  unread,
} from "./read.ts";
import { parseTarget, scopeNamespace } from "./targets.ts";
import { instantMs, type Json, stableId } from "./values.ts";

export interface LinearReaderOptions extends GovernedSource {
  /** The stable ID of the Linear organization this reader's token belongs to. */
  readonly organizationId: string;
  /** Where linked pull requests live. Without it no link is asserted. */
  readonly forge?: LinkedForge;
  /** Target repository ID per team ID, when configured for Work and offers. */
  readonly teamRepositories?: ReadonlyMap<string, string>;
  /** Pays for due issue reads when the hour has a share for deliveries. */
  readonly deliveryBudgetKey?: string;
}

export interface LinearReader extends SourceReader {
  openIssues(
    teamId: string,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<ReadOutcome<ListedIssues>>;
}

const LINEAR_ISSUE_QUERY = `query JigLinearIssue($team: String!, $issue: ID!) {
  organization { id }
  team(id: $team) {
    id
    issues(filter: { id: { eq: $issue } }, includeArchived: true, first: 1) {
      nodes {
        id identifier title url priority trashed updatedAt completedAt canceledAt
        state { name type }
        creator { id }
        assignee { id displayName }
        parent { id }
        labels(first: 64) { nodes { name } pageInfo { hasNextPage } }
        inverseRelations(first: 64) { nodes { type issue { id identifier team { id } } } pageInfo { hasNextPage } }
        attachments(first: 64) { nodes { url } pageInfo { hasNextPage } }
      }
    }
  }
  issues(filter: { id: { eq: $issue } }, includeArchived: true, first: 1) {
    nodes { id team { id } }
  }
}`;

const LINEAR_ISSUES_QUERY = `query JigLinearIssues($team: String!, $cursor: String) {
  organization { id }
  team(id: $team) {
    id
    issues(first: 100, after: $cursor, includeArchived: true) {
      nodes { id trashed }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

/** Open issues of one team, newest change first, bounded under Linear's 10,000-point query cap. */
const LINEAR_OPEN_ISSUES_QUERY = `query JigLinearOpenIssues($team: String!, $cursor: String) {
  organization { id }
  team(id: $team) {
    id
    issues(
      first: 50
      after: $cursor
      orderBy: updatedAt
      filter: { state: { type: { nin: ["completed", "canceled", "duplicate"] } } }
    ) {
      nodes {
        id
        trashed
        updatedAt
        labels(first: 64) { nodes { name } pageInfo { hasNextPage } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

interface Session {
  readonly organizationId: string;
  readonly teamId: string;
  readonly pages: PageReader;
}

/** The expected team in an answer, or why the answer proves nothing about it. */
function visibleTeam(
  answer: SourceAnswer,
  { organizationId, teamId }: Session,
): { team: Json } | { reason: CoverageGapReason } {
  const data = object(answer.data);
  const team = object(data?.team);
  if (
    !team ||
    stableId(object(data?.organization)?.id) !== organizationId ||
    stableId(team.id) !== teamId
  )
    return { reason: "not-visible" };
  return answerErrors(answer).length === 0
    ? { team }
    : { reason: "invalid-reply" };
}

function onlyNode(connection: unknown): Json | null | undefined {
  const nodes = object(connection)?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  if (nodes.length === 0) return null;
  return nodes.length === 1 ? object(nodes[0]) : undefined;
}

/** A visible team without the issue: deleted, or now in another team? Only
 * the first settles that it is gone. */
function outsideTeam(page: SourcePage): ReadOutcome<TargetAnswer> {
  const elsewhere = onlyNode(object(page.data)?.issues);
  if (elsewhere === undefined) return unread("invalid-reply");
  return elsewhere === null ? gone(page) : unread("not-visible");
}

function gone({ authorityGeneration }: SourcePage) {
  return ok({ kind: "absent", authorityGeneration } as const);
}

async function readIssue(
  session: Session,
  issueId: string,
  forge: LinkedForge | undefined,
  repositoryId: string | undefined,
): Promise<ReadOutcome<TargetAnswer>> {
  const { organizationId, teamId, pages } = session;
  const answer = await pages.page({
    operation: "JigLinearIssue",
    query: LINEAR_ISSUE_QUERY,
    variables: { team: teamId, issue: issueId },
  });
  if (!answer.ok) return answer;
  const visible = visibleTeam(answer.value, session);
  if ("reason" in visible) return unread(visible.reason);
  const issue = onlyNode(visible.team.issues);
  if (issue === null) return outsideTeam(answer.value);
  const member = onlyNode(object(answer.value.data)?.issues);
  if (
    issue?.id !== issueId ||
    member?.id !== issueId ||
    stableId(object(member.team)?.id) !== teamId
  )
    return unread("invalid-reply");
  // Linear keeps a deleted issue in the trash, and says so.
  if (issue.trashed === true) return gone(answer.value);
  const facts = linearFacts(issue, {
    organizationId,
    teamId,
    observedAtMs: pages.startedAtMs,
    ...(forge === undefined ? {} : { forge }),
    ...(repositoryId === undefined ? {} : { repositoryId }),
  });
  return facts ? ok(facts) : unread("invalid-reply");
}

/** The open issues one page shows, or undefined when a member is unreadable. */
function listedOpenIssues(
  nodes: readonly unknown[],
): ListedIssues["issues"] | undefined {
  const issues: ListedIssues["issues"][number][] = [];
  for (const node of nodes) {
    const issue = object(node);
    const itemId = stableId(issue?.id);
    const updatedAtMs = instantMs(issue?.updatedAt);
    if (!issue || itemId === undefined || updatedAtMs === undefined)
      return undefined;
    if (issue.trashed !== true)
      issues.push({
        itemId,
        updatedAtMs,
        labels: linearLabels(issue) ?? null,
      });
  }
  return issues;
}

async function listOpenIssues(
  session: Session,
  cursor: string | null,
): Promise<ReadOutcome<ListedIssues>> {
  const answer = await session.pages.page({
    operation: "JigLinearOpenIssues",
    query: LINEAR_OPEN_ISSUES_QUERY,
    variables: { team: session.teamId, cursor },
  });
  if (!answer.ok) return answer;
  const visible = visibleTeam(answer.value, session);
  if ("reason" in visible) return unread(visible.reason);
  const { issues: connection } = visible.team;
  const nodes = object(connection)?.nodes;
  const issues = Array.isArray(nodes) ? listedOpenIssues(nodes) : undefined;
  const next = nextCursor(connection);
  return issues && next !== undefined
    ? ok({ issues, next })
    : unread("incomplete-read");
}

/** The IDs one page shows, or undefined when a member hides its own. */
function listedIds(nodes: readonly unknown[]): string[] | undefined {
  const ids: string[] = [];
  for (const node of nodes) {
    const issue = object(node);
    const id = stableId(issue?.id);
    if (id === undefined) return undefined;
    if (issue?.trashed !== true) ids.push(id);
  }
  return ids;
}

async function listIssues(
  session: Session,
  cursor: string | null,
): Promise<ReadOutcome<InventoryAnswer>> {
  const answer = await session.pages.page({
    operation: "JigLinearIssues",
    query: LINEAR_ISSUES_QUERY,
    variables: { team: session.teamId, cursor },
  });
  if (!answer.ok) return answer;
  const visible = visibleTeam(answer.value, session);
  if ("reason" in visible) return unread(visible.reason);
  const { issues } = visible.team;
  const nodes = object(issues)?.nodes;
  const presentIds = Array.isArray(nodes) ? listedIds(nodes) : undefined;
  const next = nextCursor(issues);
  const { authorityGeneration } = answer.value;
  return presentIds && next !== undefined
    ? ok({ authorityGeneration, presentIds, next })
    : unread("incomplete-read");
}

export function createLinearReader(options: LinearReaderOptions): LinearReader {
  const { organizationId, forge, teamRepositories } = options;
  const partition = trackerPartition(organizationId);

  const subject = (teamId: string) =>
    ({
      kind: "tracker",
      trackerInstanceId: organizationId,
      trackerNamespace: teamId,
    }) as const;

  const background = {
    ...options,
    budgetKey: options.backgroundBudgetKey ?? options.budgetKey,
  };
  const urgent = { ...options, priority: true };
  const delivery = { ...urgent, budgetKey: options.deliveryBudgetKey };

  const open = (
    teamId: string,
    signal?: AbortSignal,
    source: GovernedSource = background,
  ): Session => ({
    organizationId,
    teamId,
    pages: startRead(source, subject(teamId), signal),
  });

  return {
    subjectOf(of, namespace) {
      return of === partition && namespace !== null
        ? subject(namespace)
        : undefined;
    },
    // A listing reads what it found itself, so a due target is one that a
    // delivery or a report named.
    isManaged: () => options.deliveryBudgetKey !== undefined,
    async read(target, signal, priority) {
      const parsed =
        target.partition === partition ? parseTarget(target) : undefined;
      if (parsed?.kind !== "issue" || parsed.namespace === null)
        return unread("outside-scope");
      const { itemId, namespace } = parsed;
      const readFrom = (source: GovernedSource) =>
        readIssue(
          open(namespace, signal, source),
          itemId,
          forge,
          teamRepositories?.get(namespace),
        );
      if (priority !== "repair")
        return await readFrom(priority === "pickup" ? urgent : background);
      const answer = await readFrom(delivery);
      return !answer.ok && answer.failure.code === "budget-exhausted"
        ? await readFrom({ ...background, priority: true })
        : answer;
    },
    async openIssues(teamId, cursor, signal) {
      return await listOpenIssues(open(teamId, signal), cursor);
    },
    async list(of, scope, cursor, signal) {
      const teamId = scopeNamespace(scope);
      return of === partition && teamId !== null
        ? await listIssues(open(teamId, signal), cursor)
        : unread("outside-scope");
    },
  };
}
