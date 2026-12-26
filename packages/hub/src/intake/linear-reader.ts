// Scope: the trusted Linear reader (OP-SRC-04). An issue is asked for through
// its team, so one answer shows whether the team is visible and whether the
// issue is in it.
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import { trackerPartition } from "../storage/records.ts";
import type { CoverageGapReason } from "../storage/source-model.ts";
import type { ListedIssues } from "./github-reader.ts";
import { answerErrors, nextCursor, wholeList } from "./graphql.ts";
import { createLinearIssueNumber } from "./linear-issue-number.ts";
import {
  type LinkedForge,
  linearBlockers,
  linearFacts,
  linearLabels,
  linearParent,
} from "./linear-facts.ts";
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
import {
  confirmedIds,
  routeIssue,
  type TeamRepositories,
} from "./team-repositories.ts";
import { issueTarget, parseTarget, scopeNamespace } from "./targets.ts";
import { instantMs, type Json, stableId, stated } from "./values.ts";

export interface LinearReaderOptions extends GovernedSource {
  /** The stable ID of the Linear organization this reader's token belongs to. */
  readonly organizationId: string;
  /** Where linked pull requests live. Without it no link is asserted. */
  readonly forge?: LinkedForge;
  /** Target repository per team ID, when configured for Work and offers. */
  readonly teamRepositories?: ReadonlyMap<string, TeamRepositories>;
  /** Pays for due issue reads when the hour has a share for deliveries. */
  readonly deliveryBudgetKey?: string;
  /** Allows foreground polling to continue when background reads use their share. */
  readonly pollingBudgetKey?: string;
}

export interface LinearReader extends SourceReader {
  /** Which issue of a team has a number, for a key that nobody has read. */
  readonly issueNumbered: ReturnType<typeof createLinearIssueNumber>;
  openIssues(
    teamId: string,
    cursor: string | null,
    signal?: AbortSignal,
    selection?: LinearIssueSelection,
  ): Promise<ReadOutcome<LinearListedIssues>>;
}

export type LinearIssueSelection =
  | { readonly label: string }
  | { readonly sinceMs: number; readonly throughMs: number };

export interface LinearListedIssues extends ListedIssues {
  readonly facts: ReadonlyMap<string, Extract<TargetAnswer, { kind: "found" }>>;
  readonly authorityGeneration: number;
}

const issueFields = (members: number) => `
  id identifier title url priority trashed updatedAt completedAt canceledAt
  state { name type }
  creator { id }
  assignee { id displayName }
  parent { id }
  labels(first: ${members}) { nodes { name } pageInfo { hasNextPage } }
  inverseRelations(first: ${members}) { nodes { type issue { id identifier team { id } } } pageInfo { hasNextPage } }
  attachments(first: ${members}) { nodes { url } pageInfo { hasNextPage } }
`;

const LINEAR_ISSUE_QUERY = `query JigLinearIssue($team: String!, $issue: ID!) {
  organization { id }
  team(id: $team) {
    id
    issues(filter: { id: { eq: $issue } }, includeArchived: true, first: 1) {
      nodes { ${issueFields(64)} }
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

const OPEN_STATES = { type: { nin: ["completed", "canceled", "duplicate"] } };

/** A page carries issue facts as well as IDs. Its nested connections have a
 * lower limit than a direct read, keeping query complexity bounded. */
const listingQuery = (
  operation: string,
  filtered: boolean,
) => `query ${operation}(
  $team: String!, $cursor: String${filtered ? ", $filter: IssueFilter!" : ""}
) {
  organization { id }
  team(id: $team) {
    id
    issues(
      first: 50
      after: $cursor
      orderBy: ${filtered ? "updatedAt" : "createdAt"}
      ${operation === CHANGED ? "includeArchived: true" : ""}
      ${filtered ? "filter: $filter" : 'filter: { state: { type: { nin: ["completed", "canceled", "duplicate"] } } }'}
    ) {
      nodes { team { id } ${issueFields(8)} }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const OPEN = "JigLinearOpenIssues";
const MARKED = "JigLinearMarkedIssues";
const CHANGED = "JigLinearChangedIssues";

const timestamp = (ms: number) =>
  Temporal.Instant.fromEpochMilliseconds(ms).toString({
    fractionalSecondDigits: 3,
  });

function listingFilter(selection: LinearIssueSelection) {
  if ("label" in selection)
    return {
      state: OPEN_STATES,
      labels: { some: { name: { eq: selection.label } } },
    };
  return {
    updatedAt: {
      gte: timestamp(selection.sinceMs),
      lte: timestamp(selection.throughMs),
    },
  };
}

interface Session {
  readonly organizationId: string;
  readonly teamId: string;
  readonly pages: PageReader;
}

/** The repository of an issue by its labels, among those its team's binding
 * names. Undefined for a team without a mapping. */
const repositoryOf = (
  issue: Json,
  mapping: TeamRepositories | undefined,
  { trackerBinding }: SourcePage,
): string | undefined =>
  mapping === undefined
    ? undefined
    : routeIssue(
        mapping,
        linearLabels(issue) ?? null,
        trackerBinding && confirmedIds(trackerBinding),
      ).repositoryId;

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
  mapping: TeamRepositories | undefined,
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
  const repositoryId = repositoryOf(issue, mapping, answer.value);
  const facts = linearFacts(issue, {
    organizationId,
    teamId,
    observedAtMs: pages.startedAtMs,
    ...(forge === undefined ? {} : { forge }),
    ...(repositoryId === undefined ? {} : { repositoryId }),
  });
  return facts ? ok(facts) : unread("invalid-reply");
}

function listedIssue(
  issue: Json,
  organizationId: string,
): ListedIssues["issues"][number] | undefined {
  const itemId = stableId(issue.id);
  const updatedAtMs = instantMs(issue.updatedAt);
  if (itemId === undefined || updatedAtMs === undefined) return undefined;
  const state = object(issue.state);
  return {
    itemId,
    updatedAtMs,
    labels: linearLabels(issue) ?? null,
    ...stated("parentIssueId", linearParent(issue)),
    blockedBy: wholeList(linearBlockers(issue, organizationId)) ?? null,
    ...(typeof state?.name === "string" ? { state: state.name } : {}),
    closed:
      typeof state?.type === "string" &&
      OPEN_STATES.type.nin.includes(state.type),
  };
}

type ListingContext = Omit<
  Parameters<typeof linearFacts>[1],
  "repositoryId"
> & {
  readonly mapping: TeamRepositories | undefined;
};

/** One listed issue with the repository it goes to, as facts and to compare
 * with what is stored. */
function routedIssue(
  issue: Json,
  { mapping, ...team }: ListingContext,
  page: SourcePage,
) {
  const seen = listedIssue(issue, team.organizationId);
  if (!seen) return undefined;
  const repositoryId = repositoryOf(issue, mapping, page);
  // A page that cuts the labels short does not say where the issue goes.
  const isRouted = typeof mapping !== "object" || seen.labels !== null;
  return {
    context: {
      ...team,
      ...(repositoryId === undefined ? {} : { repositoryId }),
    },
    listed: {
      ...seen,
      ...(isRouted ? { expectedRepositoryId: repositoryId ?? null } : {}),
    },
  };
}

function listedIssues(
  nodes: readonly unknown[],
  team: ListingContext,
  page: SourcePage,
) {
  const issues: ListedIssues["issues"][number][] = [];
  const facts = new Map<string, Extract<TargetAnswer, { kind: "found" }>>();
  for (const node of nodes) {
    const issue = object(node);
    if (!issue) return undefined;
    if (issue.trashed === true) continue;
    const routed = routedIssue(issue, team, page);
    if (!routed) return undefined;
    const { context, listed } = routed;
    const teamId = stableId(object(issue.team)?.id);
    if (teamId !== undefined && teamId !== context.teamId) return undefined;
    const found =
      teamId === context.teamId ? linearFacts(issue, context) : undefined;
    if (found) facts.set(issueTarget(context.teamId, listed.itemId), found);
    issues.push(listed);
  }
  return { issues, facts };
}

async function listOpenIssues(
  session: Session,
  cursor: string | null,
  context: ListingContext,
  selection?: LinearIssueSelection,
): Promise<ReadOutcome<LinearListedIssues>> {
  const operation =
    selection === undefined ? OPEN : "label" in selection ? MARKED : CHANGED;
  const answer = await session.pages.page({
    operation,
    query: listingQuery(operation, selection !== undefined),
    variables: {
      team: session.teamId,
      cursor,
      ...(selection === undefined ? {} : { filter: listingFilter(selection) }),
    },
  });
  if (!answer.ok) return answer;
  const visible = visibleTeam(answer.value, session);
  if ("reason" in visible) return unread(visible.reason);
  const { issues: connection } = visible.team;
  const nodes = object(connection)?.nodes;
  const listed = Array.isArray(nodes)
    ? listedIssues(nodes, context, answer.value)
    : undefined;
  const next = nextCursor(connection);
  return listed && next !== undefined && (next === null || next !== cursor)
    ? ok({
        ...listed,
        next,
        authorityGeneration: answer.value.authorityGeneration,
      })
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
  const priorityBackground = { ...background, priority: true };
  const polling = {
    ...priorityBackground,
    budgetKey: options.pollingBudgetKey ?? background.budgetKey,
  };
  const delivery = { ...urgent, budgetKey: options.deliveryBudgetKey };

  async function pollFrom<Value>(
    read: (source: GovernedSource) => Promise<ReadOutcome<Value>>,
  ) {
    const answer = await read(polling);
    return options.pollingBudgetKey !== undefined &&
      !answer.ok &&
      answer.failure.code === "budget-exhausted"
      ? await read(priorityBackground)
      : answer;
  }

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
    issueNumbered: createLinearIssueNumber(background, organizationId),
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
      if (priority === "poll") return await pollFrom(readFrom);
      if (priority !== "repair")
        return await readFrom(priority === "pickup" ? urgent : background);
      const answer = await readFrom(delivery);
      return !answer.ok && answer.failure.code === "budget-exhausted"
        ? await readFrom(priorityBackground)
        : answer;
    },
    async openIssues(teamId, cursor, signal, selection) {
      const listFrom = (source: GovernedSource) => {
        const session = open(teamId, signal, source);
        return listOpenIssues(
          session,
          cursor,
          {
            organizationId,
            teamId,
            observedAtMs: session.pages.startedAtMs,
            ...(forge === undefined ? {} : { forge }),
            mapping: teamRepositories?.get(teamId),
          },
          selection,
        );
      };
      return selection === undefined
        ? await listFrom(background)
        : await pollFrom(listFrom);
    },
    async list(of, scope, cursor, signal) {
      const teamId = scopeNamespace(scope);
      return of === partition && teamId !== null
        ? await listIssues(open(teamId, signal), cursor)
        : unread("outside-scope");
    },
  };
}
