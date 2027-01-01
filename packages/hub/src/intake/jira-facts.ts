// Scope: turn one Jira issue into the observation the contract can carry. A
// value Jira did not state, or that does not fit, is left out.
import type { IssueDependencyRef } from "@jig/protocol/contract";
import { type ListedValues, listedValue } from "../core/listed-values.ts";
import { object } from "../server/wire.ts";
import { LISTED_PRIORITY, type PriorityGap } from "../storage/source-model.ts";
import { isTracker } from "./github-facts.ts";
import { type Members, members, named, wholeList } from "./graphql.ts";
import type { TargetAnswer } from "./read.ts";
import { instantMs, type Json, stableId, stated, text } from "./values.ts";

/** One project this Hub serves. Its ID stays when somebody renames its key. */
export interface JiraProject {
  readonly projectId: string;
  readonly key: string;
  /** Where the project's issues are worked. */
  readonly repositoryId: string;
}

export interface JiraContext {
  /** The site as a source instance: `jira.<cloud ID>`. */
  readonly sourceInstanceId: string;
  readonly projects: readonly JiraProject[];
  /** What a repository's configuration lists, as far as it is known. */
  readonly listedValues?:
    | ((repositoryId: string) => ListedValues | undefined)
    | undefined;
}

type Found = Extract<TargetAnswer, { readonly kind: "found" }>;

const MAX_MEMBERS = 64;

/** What the direct read of an issue asks for, and each search for changes. */
export const JIRA_ISSUE_FIELDS = [
  "project",
  "summary",
  "status",
  "resolution",
  "resolutiondate",
  "statuscategorychangedate",
  "issuetype",
  "priority",
  "labels",
  "assignee",
  "parent",
  "issuelinks",
  "updated",
].join(",");

/** A site names its statuses itself and files each under one of these. */
const OPEN_CATEGORIES = {
  new: "queued",
  indeterminate: "in-progress",
} as const;

/** The resolutions of an issue that was closed without being done. */
const CANCELLED = new Set([
  "won't do",
  "won't fix",
  "duplicate",
  "cannot reproduce",
  "declined",
]);

/** Jira's own priorities, by name: a site can order and rename them, and the
 * list that states the order refuses OAuth tokens. */
const PRIORITIES: ReadonlyMap<string, number> = new Map([
  ["highest", 1],
  ["high", 2],
  ["medium", 3],
  ["low", 4],
  ["lowest", 4],
]);

const fold = (value: unknown) =>
  typeof value === "string" ? value.trim().toLowerCase() : undefined;

export const categoryOf = (status: unknown) =>
  object(object(status)?.statusCategory)?.key;

export const isClosed = (fields: Json) => categoryOf(fields.status) === "done";

/** `null` is a confirmed "none". A field that is missing says nothing. */
const nullable = <Value>(value: unknown, read: (value: Json) => Value) =>
  value === null ? null : read(object(value) ?? {});

function jiraWorkflow({ status, resolution }: Json) {
  const category = categoryOf(status);
  if (category !== "done") return named(OPEN_CATEGORIES, category);
  return CANCELLED.has(fold(object(resolution)?.name) ?? "")
    ? "cancelled"
    : "done";
}

/** The rank from 1 (urgent) to 4 (low), null for none or a name that a site
 * made up (clearing a previously stored rank), and undefined when the field or
 * its name is missing: a wrong rank would be worse than no rank. */
function jiraPriority(value: unknown): number | null | undefined {
  return nullable(value, ({ name }) => {
    const folded = fold(name);
    return folded ? (PRIORITIES.get(folded) ?? null) : undefined;
  });
}

/** A name that a site made up is no "none", so it is kept that there was one.
 * The name itself is kept only if the configuration lists it. */
function jiraPriorityGap(
  value: unknown,
  listedValues: () => ListedValues | undefined,
): PriorityGap | null | undefined {
  const rank = jiraPriority(value);
  if (rank === undefined) return undefined;
  if (rank !== null || value === null) return null;
  const listed = listedValues();
  if (!listed) return "unchecked";
  const name = listedValue(listed, "priority", String(object(value)?.name));
  return name === undefined ? "unlisted" : `${LISTED_PRIORITY}${name}`;
}

const projectKeyOf = (issueKey: unknown) =>
  /^([A-Z][A-Z0-9_]*)-[1-9]\d*$/.exec(String(issueKey))?.[1];

/** The issue that a link shows as blocking this one: null when the link says
 * something else, undefined when it cannot be read. */
function blockingIssue(link: Json | undefined): Json | null | undefined {
  const type = fold(object(link?.type)?.name);
  if (type === undefined) return undefined;
  if (type !== "blocks") return null;
  // Jira shows one side of a link: the outward one is what this issue blocks.
  return link?.inwardIssue === undefined && object(link?.outwardIssue)
    ? null
    : object(link?.inwardIssue);
}

/**
 * What blocks an issue. A link names the other issue's key and not its project,
 * so a project this Hub does not serve goes by its key. The Hub never reads such
 * an issue, so one that the link shows closed is left out here.
 */
function jiraBlockers(
  links: unknown,
  { sourceInstanceId, projects }: JiraContext,
): Members<IssueDependencyRef> {
  if (!Array.isArray(links)) return { complete: false };
  const servedAs = (key: string) =>
    projects.find((project) => project.key === key)?.projectId;
  const blocking = links.filter((entry) => {
    const issue = blockingIssue(object(entry));
    // A link that cannot be read stays, so that the list is not whole.
    if (!issue) return issue === undefined;
    const key = projectKeyOf(issue.key);
    const isServed = key !== undefined && servedAs(key) !== undefined;
    return isServed || !isClosed(object(issue.fields) ?? {});
  });
  return members(
    { nodes: blocking, pageInfo: { hasNextPage: false } },
    (link): IssueDependencyRef | undefined => {
      const issue = blockingIssue(link);
      const key = projectKeyOf(issue?.key);
      const issueId = stableId(issue?.id);
      const issueKey = stableId(issue?.key);
      return key && issueId && issueKey
        ? {
            trackerInstanceId: sourceInstanceId,
            namespace: servedAs(key) ?? key,
            issueId,
            issueKey,
          }
        : undefined;
    },
    MAX_MEMBERS,
  );
}

function jiraLabels(labels: unknown): readonly string[] | undefined {
  if (!Array.isArray(labels) || labels.length > MAX_MEMBERS) return undefined;
  const read = labels.flatMap((label) => text(label, 64) ?? []);
  return read.length === labels.length ? read : undefined;
}

/** Where the issue stands, and when it closed. An open issue is confirmed not
 * closed, and a status of an unknown category says neither. */
function progress(fields: Json) {
  const workflowState = jiraWorkflow(fields);
  const closedAt = fields.resolutiondate ?? fields.statuscategorychangedate;
  return {
    state: object(fields.status)?.name,
    ...stated("workflowState", workflowState),
    ...stated(
      "closedAtMs",
      isClosed(fields) ? instantMs(closedAt) : workflowState && null,
    ),
  };
}

/** What an issue says of itself. A listing and a direct read both take it from
 * here, so an issue that did not change never looks changed. */
export function jiraIssueFacts(issue: Json, context: JiraContext) {
  const fields = object(issue.fields) ?? {};
  return {
    ...progress(fields),
    ...stated("issueKey", stableId(issue.key)),
    ...stated("title", text(fields.summary, 256)),
    ...stated("priority", jiraPriority(fields.priority)),
    ...stated(
      "assignee",
      nullable(fields.assignee, ({ displayName }) => text(displayName, 256)),
    ),
    ...stated(
      "assigneeId",
      nullable(fields.assignee, ({ accountId }) => text(accountId, 128)),
    ),
    // Jira leaves the field out of an issue that has no parent.
    ...stated(
      "parentIssueId",
      nullable(fields.parent ?? null, ({ id }) => stableId(id)),
    ),
    ...stated("issueLabels", jiraLabels(fields.labels)),
    ...stated("blockedBy", wholeList(jiraBlockers(fields.issuelinks, context))),
  };
}

export const jiraIssueType = ({ fields }: Json) =>
  text(object(object(fields)?.issuetype)?.name, 128);

export function jiraFacts(
  issue: Json,
  project: JiraProject,
  observedAtMs: number,
  context: JiraContext,
): Found | undefined {
  const facts = jiraIssueFacts(issue, context);
  const sourceUpdatedAtMs = instantMs(object(issue.fields)?.updated);
  const observation = {
    sourceInstanceId: context.sourceInstanceId,
    namespace: project.projectId,
    itemId: issue.id,
    observedAtMs,
    ...facts,
  };
  if (sourceUpdatedAtMs === undefined || !isTracker(observation))
    return undefined;
  return {
    kind: "found",
    sourceUpdatedAtMs,
    coverage: facts.issueLabels && facts.blockedBy ? "complete" : "partial",
    reads: [
      {
        kind: "tracker",
        observation,
        verifiedRepositoryId: project.repositoryId,
      },
    ],
    links: [],
    ...stated("issueType", jiraIssueType(issue)),
    ...stated(
      "priorityGap",
      jiraPriorityGap(object(issue.fields)?.priority, () =>
        context.listedValues?.(project.repositoryId),
      ),
    ),
  };
}
