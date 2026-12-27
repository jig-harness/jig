// Scope: read and classify a complete GitHub epic census. Only the child
// identities and the completion result are kept, under the parent read's fence.
import {
  isEpic,
  parseTrackerLabels,
} from "../../../../plugin/shared/tracker-labels.ts";
import { gitHubModel } from "../../../../plugin/shared/tracker/github/model.ts";
import { parseGitHubSettings } from "../../../../plugin/shared/tracker/github/settings.ts";
import { trackerStateNames } from "../../../../plugin/shared/tracker/state-names.ts";
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import type { EpicWorkEvidence } from "../storage/source-model.ts";
import { visibleRepository } from "./github-base.ts";
import { issueLabels } from "./github-facts.ts";
import { EPIC_SUMMARY } from "./github-queries.ts";
import type {
  GithubEpicChildren,
  GithubRepository,
} from "./github-reader-types.ts";
import { answerErrors, Gathered } from "./graphql.ts";
import { type PageReader, type ReadOutcome, unread } from "./read.ts";
import { count, itemNumber, type Json, stableId } from "./values.ts";

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_CHILDREN = PAGE_SIZE * MAX_PAGES;
const MIN_RETRY_MS = 60_000;
const DEFAULT_RETRY_MS = 300_000;
const MAX_RETRY_MS = 3_600_000;

function retryAt(
  pages: PageReader,
  {
    code,
    holdUntilAtMs,
  }: Extract<ReadOutcome<never>, { ok: false }>["failure"],
) {
  if (code === "outside-scope") return {};
  const start = pages.startedAtMs;
  const named = holdUntilAtMs ?? start + DEFAULT_RETRY_MS;
  return {
    retryAtMs: Math.max(
      start + MIN_RETRY_MS,
      Math.min(named, start + MAX_RETRY_MS),
    ),
  };
}

const CHILDREN = `query JigEpicChildren(
  $owner: String!, $name: String!, $number: Int!, $cursor: String
) {
  repository(owner: $owner, name: $name) {
    databaseId
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    issue(number: $number) {
      number state updatedAt ${EPIC_SUMMARY}
      subIssues(first: ${PAGE_SIZE}, after: $cursor) {
        totalCount pageInfo { hasNextPage endCursor }
        nodes { number repository { databaseId } }
      }
    }
  }
}`;

export function epicSummary(subIssuesSummary: unknown) {
  const summary = object(subIssuesSummary);
  const total = count(summary?.total, Number.MAX_SAFE_INTEGER);
  const completed = count(summary?.completed, Number.MAX_SAFE_INTEGER);
  return total !== undefined && completed !== undefined && completed <= total
    ? { total, key: `${total}:${completed}` }
    : undefined;
}

/** The issue's native type: its name, null when it has none, undefined when
 * the answer did not hold the field or holds something else. */
export function issueTypeName(issue: Json): string | null | undefined {
  if (issue.issueType === null) return null;
  const name = object(issue.issueType)?.name;
  return typeof name === "string" && name.length > 0 && name.length <= 64
    ? name
    : undefined;
}

/** Whether a listed native type makes its issue an epic under the
 * repository's policy, so the issue is read before it can be offered. */
export function listedEpicType(issue: Json, policyBlob: unknown): boolean {
  const name = issueTypeName(issue);
  if (typeof name !== "string") return false;
  const labels = readPolicy(policyBlob)?.labels;
  return (
    labels !== undefined && isEpic({ labels: [], nativeType: name }, labels)
  );
}

export function epicWorkKey(
  summary: NonNullable<ReturnType<typeof epicSummary>>,
  policy: unknown,
): string {
  if (summary.total === 0) return summary.key;
  const revision = policy === null ? "missing" : object(policy)?.oid;
  return typeof revision === "string"
    ? `${summary.key}:${revision}`
    : summary.key;
}

function readPolicy(blob: unknown) {
  const file = object(blob);
  if (
    blob !== null &&
    (file?.isTruncated !== false || typeof file.text !== "string")
  )
    return undefined;
  try {
    const config =
      blob === null ? {} : object(Bun.YAML.parse(String(file?.text)) ?? {});
    if (!config) return undefined;
    const tracker = object(config.issue_tracker);
    const labels = parseTrackerLabels(config);
    const states = trackerStateNames(tracker?.states);
    const settings = parseGitHubSettings(tracker?.github);
    const ops = states.ops_pending?.toLowerCase();
    const personCheckLabel =
      ops !== undefined &&
      ![states.in_review, states.pr_open].some(
        (state) => state?.toLowerCase() === ops,
      ) &&
      settings.statesFrom === "labels";
    return { labels, model: gitHubModel(states, settings), personCheckLabel };
  } catch (error) {
    if (error instanceof Error) return undefined;
    throw error;
  }
}

type Policy = NonNullable<ReturnType<typeof readPolicy>>;

function issueRef(node: unknown) {
  const issue = object(node);
  const namespace = stableId(object(issue?.repository)?.databaseId);
  const number = itemNumber(issue?.number);
  return namespace && number !== undefined ? { namespace, number } : undefined;
}

function childFinished(
  child: Json,
  parent: ChildRef,
  policy: Policy,
): ReadOutcome<boolean> {
  const reported = issueRef(child.parent);
  if (
    reported?.namespace !== parent.namespace ||
    reported.number !== parent.number
  )
    return unread("source-moved");
  if (child.state === "CLOSED") return ok(true);
  const labels = issueLabels(child);
  if (child.state !== "OPEN" || !labels) return unread("incomplete-read");
  return ok(
    policy.model
      .visibleLabels([...labels])
      .some((label) => policy.labels.extractableTails.includes(label)) ||
      (policy.personCheckLabel &&
        policy.model.stateOf({
          open: true,
          stateReason: null,
          labels: [...labels],
          status: null,
        }) === "ops_pending"),
  );
}

function groupChildren(nodes: readonly unknown[], parent: ChildRef) {
  const groups = new Map<string, Set<number>>();
  for (const node of nodes) {
    const child = issueRef(node);
    if (
      !child ||
      (child.namespace === parent.namespace && child.number === parent.number)
    )
      return undefined;
    const numbers = groups.get(child.namespace) ?? new Set<number>();
    if (numbers.has(child.number)) return undefined;
    numbers.add(child.number);
    groups.set(child.namespace, numbers);
  }
  return groups;
}

type ChildRef = NonNullable<ReturnType<typeof issueRef>>;

/** The list of sub-issues can name another repository. Read child state
 * and labels only with the governed reader for that child's repository. */
export async function readEpicChildFacts(
  pages: PageReader,
  repository: GithubRepository,
  numbers: readonly number[],
): Promise<ReadOutcome<readonly Json[]>> {
  const variables: Record<string, unknown> = {
    owner: repository.owner,
    name: repository.name,
  };
  const declared = numbers.map((number, index) => {
    variables[`n${index}`] = number;
    return `$n${index}: Int!`;
  });
  const selected = numbers.map(
    (_, index) =>
      `i${index}: issue(number: $n${index}) {
      number state parent { number repository { databaseId } }
      labels(first: 64) { nodes { name } pageInfo { hasNextPage } }
    }`,
  );
  const answer = await pages.page(
    {
      operation: "JigEpicChildFacts",
      query: `query JigEpicChildFacts($owner: String!, $name: String!, ${declared.join(", ")}) {
      repository(owner: $owner, name: $name) {
        databaseId owner { ... on User { databaseId } ... on Organization { databaseId } }
        ${selected.join("\n")}
      }
    }`,
      variables,
    },
    "background",
  );
  if (!answer.ok) return answer;
  if (answerErrors(answer.value).length) return unread("incomplete-read");
  const enclosing = visibleRepository(answer.value, repository);
  const facts = numbers.flatMap((number, index) => {
    const issue = object(enclosing?.[`i${index}`]);
    return issue?.number === number ? [issue] : [];
  });
  return facts.length === numbers.length
    ? ok(facts)
    : unread("incomplete-read");
}

async function childGroupsFinished(
  groups: ReadonlyMap<string, ReadonlySet<number>>,
  parent: ChildRef,
  policy: Policy,
  read: GithubEpicChildren,
): Promise<ReadOutcome<boolean>> {
  const batches = [...groups].flatMap(([namespace, group]) => {
    const numbers = [...group];
    return Array.from(
      { length: Math.ceil(numbers.length / PAGE_SIZE) },
      (_, index) => {
        const first = index * PAGE_SIZE;
        return { namespace, numbers: numbers.slice(first, first + PAGE_SIZE) };
      },
    );
  });
  if (batches.length > MAX_PAGES) return ok(false);
  for (const { namespace, numbers } of batches) {
    const facts = await read(namespace, numbers);
    if (!facts.ok) return facts;
    for (const child of facts.value) {
      const finished = childFinished(child, parent, policy);
      if (!finished.ok || !finished.value) return finished;
    }
  }
  return ok(true);
}

async function childNodes(
  pages: PageReader,
  repository: GithubRepository,
  parent: Json,
  summary: NonNullable<ReturnType<typeof epicSummary>>,
) {
  const children = new Gathered();
  const { owner, name } = repository;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = await pages.page(
      {
        operation: "JigEpicChildren",
        query: CHILDREN,
        variables: {
          owner,
          name,
          number: parent.number,
          cursor: children.cursor,
        },
      },
      "background",
    );
    if (!answer.ok) return answer;
    if (answerErrors(answer.value).length) return unread("incomplete-read");
    const issue = object(visibleRepository(answer.value, repository)?.issue);
    const connection = object(issue?.subIssues);
    if (
      !issue ||
      issue.number !== parent.number ||
      issue.state !== "OPEN" ||
      issue.updatedAt !== parent.updatedAt ||
      epicSummary(issue.subIssuesSummary)?.key !== summary.key ||
      connection?.totalCount !== summary.total ||
      !children.add(connection) ||
      children.nodes.length > summary.total
    )
      return unread("incomplete-read");
    if (children.done)
      return children.nodes.length === summary.total
        ? ok(children.nodes)
        : unread("incomplete-read");
  }
  return unread("incomplete-read");
}

export async function readGithubEpicWork(
  pages: PageReader,
  repository: GithubRepository,
  issue: Json,
  policyBlob: unknown,
  read: GithubEpicChildren,
): Promise<EpicWorkEvidence | undefined> {
  const summary = epicSummary(issue.subIssuesSummary);
  if (!summary) return undefined;
  const key = epicWorkKey(summary, policyBlob);
  const unproven = { summary: key, complete: false };
  if (issue.state !== "OPEN" || summary.total === 0)
    return { ...unproven, children: [] };
  if (summary.total > MAX_CHILDREN) return unproven;
  const policy = readPolicy(policyBlob);
  const labels = issueLabels(issue);
  if (!policy || !labels) return unproven;
  if (
    !isEpic({ labels, nativeType: issueTypeName(issue) ?? null }, policy.labels)
  )
    return { ...unproven, children: [] };
  const nodes = await childNodes(pages, repository, issue, summary);
  const number = itemNumber(issue.number);
  if (!nodes.ok) return { ...unproven, ...retryAt(pages, nodes.failure) };
  if (number === undefined) return unproven;
  const parent = { namespace: repository.repositoryId, number };
  const groups = groupChildren(nodes.value, parent);
  if (!groups) return unproven;
  const children = [...groups].flatMap(([namespace, numbers]) =>
    [...numbers].map((id) => ({ namespace, issueId: String(id) })),
  );
  const answer = await childGroupsFinished(groups, parent, policy, read);
  return answer.ok
    ? { summary: key, children, complete: answer.value }
    : { ...unproven, children, ...retryAt(pages, answer.failure) };
}
