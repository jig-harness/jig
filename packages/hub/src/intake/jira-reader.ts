// Scope: the trusted reader of one Jira Cloud site (OP-SRC-04). A search only
// says which issues changed: Jira's index can be behind, so what the Hub knows
// of an issue always comes from a direct read of it.
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import { trackerPartition } from "../storage/records.ts";
import type { ListedIssue } from "../storage/source-listing.ts";
import type { CoverageGapReason } from "../storage/source-model.ts";
import {
  categoryOf,
  isClosed,
  JIRA_ISSUE_FIELDS,
  type JiraContext,
  jiraFacts,
  jiraIssueFacts,
  jiraIssueType,
  type JiraProject,
} from "./jira-facts.ts";
import type {
  LinearIssueSelection,
  LinearListedIssues,
  LinearReader,
} from "./linear-reader.ts";
import type { NumberedIssue } from "./linear-issue-number.ts";
import type { LinearStart } from "./linear-pickup-label.ts";
import {
  type GovernedSource,
  type InventoryAnswer,
  type PageOptions,
  type PageReader,
  type ReadOutcome,
  type RestPage,
  type SourcePage,
  startRead,
  type TargetAnswer,
  unread,
} from "./read.ts";
import { parseTarget, scopeNamespace } from "./targets.ts";
import { type TrackerLaneOptions, trackerLanes } from "./tracker-lanes.ts";
import { instantMs, type Json, stableId, stated, text } from "./values.ts";

export interface JiraReaderOptions
  extends TrackerLaneOptions<RestPage>,
    JiraContext {
  /** Told before each read of `JIRA_SITE_READS`. What it returns is called only
   * once the reader could use the answer. */
  readonly siteRead: (path: string) => () => void;
}

const LISTED_PER_PAGE = "100";
/** The storage records at most this many IDs of an inventory at once. */
const IDS_PER_PAGE = "500";
/** How long an isolated unreachable or timed-out issue waits before retry. */
const ISOLATED_HOLD_MS = 300_000;
/** Bound a single isolated issue read so a hanging issue leaves time for the
 * site check within the read deadline. */
const ISOLATED_ISSUE_TIMEOUT_MS = 4_000;
/** Bound a site check inside the outer read deadline so a hanging site check
 * exhausts as unreachable and opens the site breaker. */
const SITE_CHECK_TIMEOUT_MS = 4_000;

const ISOLATED_ISSUE_PAGE: PageOptions = {
  isolated: true,
  singleAttempt: true,
  timeoutMs: ISOLATED_ISSUE_TIMEOUT_MS,
};
const SITE_CHECK_PAGE: PageOptions = {
  singleAttempt: true,
  timeoutMs: SITE_CHECK_TIMEOUT_MS,
  timeoutOpensBreaker: true,
};

type JiraSiteRead = JiraReaderOptions["siteRead"];

const isIsolatedFault = (code: CoverageGapReason) =>
  code === "server-fault" ||
  code === "unreachable" ||
  code === "deadline-passed";

export const JIRA_PROFILE_PATH = "/rest/api/3/myself";
const SEARCH_PATH = "/rest/api/3/search/jql";
/** The paths that no missing issue or project refuses, so a refusal of one is
 * a refusal of the token. Every search for changes asks both. */
export const JIRA_SITE_READS: ReadonlySet<string> = new Set([
  JIRA_PROFILE_PATH,
  SEARCH_PATH,
]);

interface Session {
  readonly project: JiraProject;
  readonly pages: PageReader<RestPage>;
}

interface IssuePage {
  readonly issues: readonly Json[];
  readonly next: string | null;
  readonly authorityGeneration: number;
}

const quoted = (value: string) =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', String.raw`\"`)}"`;

/**
 * A moment as a Jira search takes it: whole minutes of a clock in `timeZone`,
 * without an offset. Where clocks go back, one such time names two moments.
 * This one is then written an hour earlier, so the search never begins late.
 */
export function jiraSearchTime(atMs: number, timeZone: string): string {
  const instant = Temporal.Instant.fromEpochMilliseconds(atMs);
  const local = instant.toZonedDateTimeISO(timeZone);
  const later = local.toPlainDateTime().toZonedDateTime(timeZone, {
    disambiguation: "later",
  });
  const lateBy = later.epochMilliseconds - atMs;
  const from = instant
    .subtract({ milliseconds: Math.max(0, lateBy) })
    .toZonedDateTimeISO(timeZone)
    .toPlainDateTime();
  return from.toString({ smallestUnit: "minute" }).replace("T", " ");
}

function timeZoneOf(profile: unknown): string | undefined {
  const timeZone = object(profile)?.timeZone;
  if (typeof timeZone !== "string") return undefined;
  try {
    jiraSearchTime(0, timeZone);
    return timeZone;
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/** The search for a listing. A change moves an issue to the front of the newest
 * first, so no page after it loses one. */
function listingQuery(
  { projectId }: JiraProject,
  selection: LinearIssueSelection | undefined,
  timeZone: string,
): string {
  const project = `project = ${projectId}`;
  // The sweep also takes what closed or changed lately: the search can have
  // shown that later than the search for changes looked back.
  if (selection === undefined)
    return `${project} AND (statusCategory != Done OR updated >= "-1d") ORDER BY created ASC, key ASC`;
  if ("label" in selection)
    return `${project} AND statusCategory != Done AND labels = ${quoted(selection.label)} ORDER BY updated DESC, key DESC`;
  const since = jiraSearchTime(selection.sinceMs, timeZone);
  return `${project} AND updated >= "${since}" ORDER BY updated DESC, key DESC`;
}

/** The pages of one search have to ask the same question, also after a pause or
 * a restart, so the cursor of a search for changes carries its time zone. The
 * name of a zone has no space. */
function zonedCursor(
  cursor: string | null,
): readonly [zone: string | undefined, token: string | null] {
  const at = cursor?.indexOf(" ") ?? -1;
  return cursor === null || at < 1
    ? [undefined, null]
    : [cursor.slice(0, at), cursor.slice(at + 1)];
}

async function searchPage(
  pages: PageReader<RestPage>,
  operation: string,
  cursor: string | null,
  query: Readonly<Record<string, string>>,
): Promise<ReadOutcome<IssuePage>> {
  const answer = await pages.page({
    operation,
    path: SEARCH_PATH,
    query: {
      ...query,
      ...(cursor === null ? {} : { nextPageToken: cursor }),
    },
  });
  if (!answer.ok) return answer;
  const page = object(answer.value.data);
  const listed = Array.isArray(page?.issues) ? page.issues.map(object) : null;
  const issues = listed?.filter((issue) => issue !== undefined);
  const next = nextToken(page, cursor);
  return issues === undefined ||
    issues.length !== listed?.length ||
    next === undefined
    ? unread("incomplete-read")
    : ok({
        issues,
        next,
        authorityGeneration: answer.value.authorityGeneration,
      });
}

/** The token of the next page: null after the last one, undefined when the
 * answer does not say or names the page it is itself. */
function nextToken(page: Json | undefined, cursor: string | null) {
  const { isLast, nextPageToken: token = null } = page ?? {};
  if (isLast === true || (token === null && isLast !== false)) return null;
  return typeof token === "string" && token !== "" && token !== cursor
    ? token
    : undefined;
}

const projectOf = (issue: Json | undefined) =>
  stableId(object(object(issue?.fields)?.project)?.id);

/** A change of one of these facts can leave the issue's time as it was: an issue
 * that blocks it closes, or its project gets another key. */
function listedIssue(
  issue: Json,
  { projectId, repositoryId }: JiraProject,
  context: JiraContext,
): ListedIssue | undefined {
  const itemId = stableId(issue.id);
  const fields = object(issue.fields) ?? {};
  const updatedAtMs = instantMs(fields.updated);
  const {
    state,
    closedAtMs: _closedAtMs,
    issueLabels,
    ...facts
  } = jiraIssueFacts(issue, context);
  return itemId === undefined ||
    updatedAtMs === undefined ||
    projectOf(issue) !== projectId
    ? undefined
    : {
        ...facts,
        itemId,
        updatedAtMs,
        ...(typeof state === "string" ? { state } : {}),
        ...stated("labels", issueLabels),
        ...stated("issueType", jiraIssueType(issue)),
        closed: isClosed(fields),
        expectedRepositoryId: repositoryId,
      };
}

const issuePage = (issueId: string, fields: string): RestPage => ({
  operation: "JigJiraIssue",
  path: `/rest/api/3/issue/${encodeURIComponent(issueId)}`,
  query: { fields },
});
const projectPage = ({ projectId }: JiraProject): RestPage => ({
  operation: "JigJiraProject",
  path: `/rest/api/3/project/${projectId}`,
});

/** Jira answers the same for an issue that is gone and one it hides. Only a
 * credential that still sees the project shows that this one is not there. */
const mayBeMissing = ({
  code,
  sent,
  credentialRefused,
}: Extract<ReadOutcome<SourcePage>, { ok: false }>["failure"]): boolean =>
  code === "access-missing" && Boolean(sent) && !credentialRefused;

async function missingIssue(
  { pages, project }: Session,
  failed: Extract<ReadOutcome<SourcePage>, { ok: false }>,
): Promise<ReadOutcome<TargetAnswer>> {
  if (!mayBeMissing(failed.failure)) return failed;
  const answer = await pages.page(
    projectPage(project),
    undefined,
    SITE_CHECK_PAGE,
  );
  if (!answer.ok) return answer;
  return stableId(object(answer.value.data)?.id) === project.projectId
    ? ok({
        kind: "absent",
        authorityGeneration: answer.value.authorityGeneration,
      })
    : unread("not-visible");
}

async function readIssue(
  session: Session,
  issueId: string,
  context: JiraContext,
): Promise<ReadOutcome<TargetAnswer>> {
  const { pages, project } = session;
  const answer = await pages.page(
    issuePage(issueId, JIRA_ISSUE_FIELDS),
    undefined,
    ISOLATED_ISSUE_PAGE,
  );
  if (!answer.ok) return await missingIssue(session, answer);
  const issue = object(answer.value.data);
  if (issue?.id !== issueId) return unread("invalid-reply");
  const inProject = projectOf(issue);
  if (inProject === undefined) return unread("invalid-reply");
  // The issue was moved, and its new project may be another Hub's.
  if (inProject !== project.projectId) return unread("not-visible");
  const facts = jiraFacts(issue, project, pages.startedAtMs, context);
  return facts ? ok(facts) : unread("invalid-reply");
}

const keyOf = (of: Json | undefined) => text(of?.key, 100)?.toUpperCase();

async function readProjectKey(
  { pages, project }: Session,
  options?: PageOptions,
) {
  const answer = await pages.page(projectPage(project), undefined, options);
  const seen = answer.ok ? object(answer.value.data) : undefined;
  const teamKey = keyOf(seen);
  return teamKey && stableId(seen?.id) === project.projectId
    ? teamKey
    : undefined;
}

/** Which issue Jira finds by this exact key; never guesses another prefix. */
async function numberedIssue(
  session: Session,
  number: number,
  prefix = session.project.key,
): Promise<NumberedIssue | undefined> {
  const { pages, project } = session;
  const found = await pages.page(
    issuePage(`${prefix}-${number}`, "project"),
    undefined,
    true,
  );
  let moved: Pick<NumberedIssue, "itemId" | "elsewhere"> = {};
  if (found.ok) {
    const issue = object(found.value.data);
    const inProject = projectOf(issue);
    const itemId = stableId(issue?.id);
    if (inProject === undefined || itemId === undefined) return undefined;
    if (inProject === project.projectId) {
      const teamKey = keyOf(object(object(issue?.fields)?.project));
      return teamKey ? { teamKey, itemId } : undefined;
    }
    moved = { itemId, elsewhere: inProject };
  } else if (!mayBeMissing(found.failure)) return undefined;
  const teamKey = await readProjectKey(session);
  return teamKey ? { teamKey, ...moved } : undefined;
}

export function createJiraReader(options: JiraReaderOptions): LinearReader {
  const { sourceInstanceId, projects, listedValues, siteRead } = options;
  const context = { sourceInstanceId, projects, listedValues };
  const partition = trackerPartition(sourceInstanceId);
  const { background, pollFrom, readFrom } = trackerLanes(options);
  const subject = (projectId: string) =>
    ({
      kind: "tracker",
      trackerInstanceId: sourceInstanceId,
      trackerNamespace: projectId,
    }) as const;
  const served = (projectId: string | null) =>
    projects.find((project) => project.projectId === projectId);
  const open = (
    project: JiraProject,
    signal?: AbortSignal,
    source: GovernedSource<RestPage> = background,
  ): Session => ({
    project,
    pages: startRead(source, subject(project.projectId), signal),
  });

  const profileZone = ({ pages }: Session, pageOptions?: PageOptions) =>
    readProfileZone(pages, siteRead, pageOptions);

  async function listIssues(
    session: Session,
    cursor: string | null,
    selection: LinearIssueSelection | undefined,
  ): Promise<ReadOutcome<LinearListedIssues>> {
    const isZoned = selection !== undefined && "sinceMs" in selection;
    const [begunIn, token] = isZoned ? zonedCursor(cursor) : ["UTC", cursor];
    const zone =
      begunIn === undefined ? await profileZone(session) : ok(begunIn);
    if (!zone.ok) return zone;
    const answered = siteRead(SEARCH_PATH);
    const page = await searchPage(session.pages, "JigJiraIssues", token, {
      jql: listingQuery(session.project, selection, zone.value),
      maxResults: LISTED_PER_PAGE,
      fields: JIRA_ISSUE_FIELDS,
    });
    if (!page.ok) return page;
    const { next, authorityGeneration } = page.value;
    const issues: ListedIssue[] = [];
    for (const issue of page.value.issues) {
      const listed = listedIssue(issue, session.project, context);
      if (!listed) return unread("incomplete-read");
      issues.push(listed);
    }
    answered();
    // Without facts, every issue that changed is read directly.
    return ok({
      issues,
      next: isZoned && next !== null ? `${zone.value} ${next}` : next,
      authorityGeneration,
      facts: new Map(),
    });
  }

  async function listIds(
    { pages, project }: Session,
    cursor: string | null,
  ): Promise<ReadOutcome<InventoryAnswer>> {
    const answered = siteRead(SEARCH_PATH);
    const page = await searchPage(pages, "JigJiraInventory", cursor, {
      jql: `project = ${project.projectId} ORDER BY created ASC, key ASC`,
      maxResults: IDS_PER_PAGE,
      fields: "id",
    });
    if (!page.ok) return page;
    const { issues, next, authorityGeneration } = page.value;
    const presentIds = issues.flatMap(({ id }) => stableId(id) ?? []);
    if (presentIds.length !== issues.length) return unread("incomplete-read");
    answered();
    return ok({ authorityGeneration, presentIds, next });
  }

  async function readGovernedIssue(
    project: JiraProject,
    itemId: string,
    signal: AbortSignal | undefined,
    source: GovernedSource<RestPage>,
  ): Promise<ReadOutcome<TargetAnswer>> {
    const answer = await readIssue(
      open(project, signal, source),
      itemId,
      context,
    );
    if (source.isolated || answer.ok || signal?.aborted) return answer;
    const { code, holdUntilAtMs, cause, sent } = answer.failure;
    if (!isIsolatedFault(code) || sent === false) return answer;
    const siteFailure = await checkSiteHealth(
      source,
      subject(project.projectId),
      signal,
      siteRead,
    );
    if (siteFailure) return siteFailure;
    return holdUntilAtMs === null && code !== "server-fault"
      ? unread(
          code,
          source.governed.clock.wallMs() + ISOLATED_HOLD_MS,
          cause,
          sent,
        )
      : answer;
  }

  return {
    subjectOf: (of, namespace) =>
      of === partition && namespace !== null ? subject(namespace) : undefined,
    isManaged: () => options.deliveryBudgetKey !== undefined,
    async read(target, signal, priority) {
      const parsed =
        target.partition === partition ? parseTarget(target) : undefined;
      const project =
        parsed?.kind === "issue" ? served(parsed.namespace) : undefined;
      if (parsed?.kind !== "issue" || !project) return unread("outside-scope");
      return await readFrom(priority, (source) =>
        readGovernedIssue(project, parsed.itemId, signal, source),
      );
    },
    async openIssues(projectId, cursor, signal, selection) {
      const project = served(projectId);
      if (!project) return unread("outside-scope");
      const listFrom = (source: GovernedSource<RestPage>) =>
        listIssues(open(project, signal, source), cursor, selection);
      return selection === undefined
        ? await listFrom(background)
        : await pollFrom(listFrom);
    },
    async issueNumbered(projectId, number, signal, prefix) {
      const project = served(projectId);
      return project && numberedIssue(open(project, signal), number, prefix);
    },
    async projectKey(projectId, signal) {
      const project = served(projectId);
      // A merge waits for this answer, so a site that hangs is left soon.
      return (
        project && readProjectKey(open(project, signal), ISOLATED_ISSUE_PAGE)
      );
    },
    async list(of, scope, cursor, signal) {
      const project = served(scopeNamespace(scope));
      return of === partition && project
        ? await listIds(open(project, signal), cursor)
        : unread("outside-scope");
    },
  };
}

const STARTS: ReadonlyMap<unknown, LinearStart> = new Map([
  ["new", "ready"],
  ["indeterminate", "taken"],
  ["done", "closed"],
]);

function startOf({ status, assignee }: Json): LinearStart | undefined {
  const start = STARTS.get(categoryOf(status));
  if (start !== "ready" || assignee === null) return start;
  return assignee === undefined ? undefined : "taken";
}

/** Jira reads the times of a search on the clock of the profile that asks,
 * and its owner can change that zone, so each listing begins by asking. */
async function readProfileZone(
  pages: PageReader<RestPage>,
  siteRead: JiraSiteRead,
  pageOptions?: PageOptions,
): Promise<ReadOutcome<string>> {
  const answered = siteRead(JIRA_PROFILE_PATH);
  const profile = await pages.page(
    { operation: "JigJiraProfile", path: JIRA_PROFILE_PATH },
    undefined,
    pageOptions,
  );
  if (!profile.ok) return profile;
  const timeZone = timeZoneOf(profile.value.data);
  if (timeZone === undefined) return unread("invalid-reply");
  answered();
  return ok(timeZone);
}

/** Check whether the Jira site answers after an isolated issue failure. A 5xx
 * or timeout opens the site breaker; 401/429 and other failures propagate so
 * callers stop instead of treating the failure as a single sick issue. */
async function checkSiteHealth(
  source: GovernedSource<RestPage>,
  subject: {
    readonly kind: "tracker";
    readonly trackerInstanceId: string;
    readonly trackerNamespace: string;
  },
  signal: AbortSignal | undefined,
  siteRead: JiraSiteRead,
): Promise<ReadOutcome<TargetAnswer> | undefined> {
  const check = await readProfileZone(
    startRead(source, subject, signal),
    siteRead,
    SITE_CHECK_PAGE,
  );
  if (check.ok) return undefined;
  const { code, holdUntilAtMs, cause } = check.failure;
  if (
    code === "server-fault" ||
    code === "unreachable" ||
    code === "breaker-open"
  )
    return unread("breaker-open", holdUntilAtMs, cause);
  return check;
}

/** Whether the issue can start now, or undefined when Jira does not say. */
export function createJiraStartCheck(
  source: GovernedSource<RestPage>,
  sourceInstanceId: string,
  siteRead: JiraSiteRead = () => () => undefined,
) {
  const prioritySource = { ...source, priority: true };
  return async (
    projectId: string,
    issueId: string,
    signal: AbortSignal,
  ): Promise<LinearStart | undefined> => {
    const subject = {
      kind: "tracker",
      trackerInstanceId: sourceInstanceId,
      trackerNamespace: projectId,
    } as const;
    const found = await startRead(prioritySource, subject, signal).page(
      issuePage(issueId, "project,status,assignee"),
      undefined,
      ISOLATED_ISSUE_PAGE,
    );
    if (!found.ok) {
      if (
        !signal.aborted &&
        isIsolatedFault(found.failure.code) &&
        found.failure.sent !== false
      )
        await checkSiteHealth(prioritySource, subject, signal, siteRead);
      return undefined;
    }
    const issue = object(found.value.data);
    if (issue?.id !== issueId || projectOf(issue) !== projectId)
      return undefined;
    return startOf(object(issue.fields) ?? {});
  };
}
