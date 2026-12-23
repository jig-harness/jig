// Scope: read and classify a complete GitHub epic census. Only the child
// identities and the completion result are kept, under the parent read's fence.
import {
  isEpic,
  parseTrackerLabels,
} from "../../../../plugin/shared/tracker-labels.ts";
import { gitHubModel } from "../../../../plugin/shared/tracker/github/model.ts";
import { parseGitHubSettings } from "../../../../plugin/shared/tracker/github/settings.ts";
import { trackerStateNames } from "../../../../plugin/shared/tracker/state-names.ts";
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
import type { PageReader } from "./read.ts";
import { count, itemNumber, type Json, stableId } from "./values.ts";

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_CHILDREN = PAGE_SIZE * MAX_PAGES;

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

function childFinished(child: Json, policy: Policy) {
  if (child.state === "CLOSED") return true;
  if (child.state !== "OPEN") return false;
  const labels = issueLabels(child);
  if (!labels) return false;
  return (
    policy.model
      .visibleLabels([...labels])
      .some((label) => policy.labels.extractableTails.includes(label)) ||
    (policy.personCheckLabel &&
      policy.model.stateOf({
        open: true,
        stateReason: null,
        labels: [...labels],
        status: null,
      }) === "ops_pending")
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
): Promise<readonly Json[] | undefined> {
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
  if (!answer.ok || answerErrors(answer.value).length) return undefined;
  const enclosing = visibleRepository(answer.value, repository);
  const facts = numbers.flatMap((number, index) => {
    const issue = object(enclosing?.[`i${index}`]);
    return issue?.number === number ? [issue] : [];
  });
  return facts.length === numbers.length ? facts : undefined;
}

async function childGroupsFinished(
  groups: ReadonlyMap<string, ReadonlySet<number>>,
  parent: ChildRef,
  policy: Policy,
  read: GithubEpicChildren,
) {
  let calls = 0;
  for (const [namespace, group] of groups) {
    const numbers = [...group];
    for (let index = 0; index < numbers.length; index += PAGE_SIZE) {
      if (++calls > MAX_PAGES) return false;
      const batch = numbers.slice(index, index + PAGE_SIZE);
      const facts = await read(namespace, batch);
      if (
        !facts?.every((child) => {
          const reported = issueRef(child.parent);
          return (
            reported?.namespace === parent.namespace &&
            reported.number === parent.number &&
            childFinished(child, policy)
          );
        })
      )
        return false;
    }
  }
  return true;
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
    if (!answer.ok || answerErrors(answer.value).length) return undefined;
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
      return undefined;
    if (children.done)
      return children.nodes.length === summary.total
        ? children.nodes
        : undefined;
  }
  return undefined;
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
  const unproven = { summary: summary.key, complete: false };
  if (issue.state !== "OPEN" || summary.total === 0)
    return { ...unproven, children: [] };
  if (summary.total > MAX_CHILDREN) return unproven;
  const policy = readPolicy(policyBlob);
  const labels = issueLabels(issue);
  if (!policy || !labels) return unproven;
  const nativeType = object(issue.issueType)?.name;
  if (
    !isEpic(
      {
        labels,
        nativeType: typeof nativeType === "string" ? nativeType : null,
      },
      policy.labels,
    )
  )
    return { ...unproven, children: [] };
  const nodes = await childNodes(pages, repository, issue, summary);
  const number = itemNumber(issue.number);
  if (!nodes || number === undefined) return unproven;
  const parent = { namespace: repository.repositoryId, number };
  const groups = groupChildren(nodes, parent);
  if (!groups) return unproven;
  const children = [...groups].flatMap(([namespace, numbers]) =>
    [...numbers].map((id) => ({ namespace, issueId: String(id) })),
  );
  return {
    summary: summary.key,
    children,
    complete: await childGroupsFinished(groups, parent, policy, read),
  };
}
