// Scope: a live GitHub check of who last marked an unassigned issue ready.
import { object } from "../server/wire.ts";
import { visibleRepository } from "./github-base.ts";
import { issueLabels } from "./github-facts.ts";
import type { GithubRepository } from "./github-reader-types.ts";
import { answerErrors } from "./graphql.ts";
import type { PageReader } from "./read.ts";
import type { ReviewPermission } from "./github-review-permission.ts";

const QUERY = `query JigIdleFill($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    databaseId
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    issue(number: $number) {
      number state updatedAt issueType { name } subIssues(first: 1) { totalCount }
      assignmentEvents: timelineItems(itemTypes: [ASSIGNED_EVENT, UNASSIGNED_EVENT], last: 2) {
        nodes {
          __typename
          ... on AssignedEvent { createdAt assignee { ... on User { login } } }
          ... on UnassignedEvent { createdAt }
        }
      }
      assignees(first: 1) { totalCount nodes { login } }
      blockedBy(first: 64) { nodes { state repository { databaseId } } pageInfo { hasNextPage } }
      labels(first: 64) { nodes { name } pageInfo { hasNextPage } }
      timelineItems(itemTypes: [LABELED_EVENT, UNLABELED_EVENT, REOPENED_EVENT], last: 100) {
        nodes {
          __typename
          ... on LabeledEvent { label { name } actor { __typename login ... on User { databaseId } } }
          ... on UnlabeledEvent { label { name } }
        }
      }
    }
  }
}`;

const labelName = (event: unknown) => object(object(event)?.label)?.name;

export interface IdleAssignment {
  readonly assignee: string;
  readonly revision?: number;
}

const time = (value: unknown) =>
  typeof value === "string" ? Date.parse(value) : NaN;

/** An assignment made again in the same second must not look like the
 * acknowledged write. Verify the newest event and its predecessor. */
function originalAssignment(
  issue: Record<string, unknown>,
  { assignee, revision }: IdleAssignment,
): boolean {
  if (revision === undefined) return true;
  const events = object(issue.assignmentEvents)?.nodes;
  if (!Array.isArray(events) || time(issue.updatedAt) !== revision)
    return false;
  const latest = object(events.at(-1));
  const login = object(latest?.assignee)?.login;
  return (
    latest?.__typename === "AssignedEvent" &&
    typeof login === "string" &&
    login.toLowerCase() === assignee &&
    time(latest.createdAt) === revision &&
    events
      .slice(0, -1)
      .every((event) => time(object(event)?.createdAt) < revision)
  );
}

function expectedAssignment(
  issue: Record<string, unknown>,
  assignment: IdleAssignment | undefined,
) {
  const assignees = object(issue.assignees);
  if (!assignment) return assignees?.totalCount === 0;
  const nodes = assignees?.nodes;
  const login =
    Array.isArray(nodes) && nodes.length === 1
      ? object(nodes[0])?.login
      : undefined;
  return (
    assignees?.totalCount === 1 &&
    typeof login === "string" &&
    login.toLowerCase() === assignment.assignee &&
    originalAssignment(issue, assignment)
  );
}

function unblocked(value: unknown, repositoryId: string): boolean {
  const blockers = object(value);
  return (
    object(blockers?.pageInfo)?.hasNextPage === false &&
    Array.isArray(blockers?.nodes) &&
    blockers.nodes.every((entry) => {
      const blocker = object(entry);
      return (
        blocker?.state === "CLOSED" &&
        String(object(blocker.repository)?.databaseId) === repositoryId
      );
    })
  );
}

async function markedByWriter(
  events: readonly unknown[],
  readyLabel: string,
  permission: ReviewPermission,
) {
  const mark = events
    .map(object)
    .findLast(
      (event) =>
        !event ||
        event.__typename === "ReopenedEvent" ||
        typeof labelName(event) !== "string" ||
        String(labelName(event)).toLowerCase() === readyLabel,
    );
  if (
    mark?.__typename !== "LabeledEvent" ||
    typeof labelName(mark) !== "string" ||
    String(labelName(mark)).toLowerCase() !== readyLabel ||
    !(await permission.read(object(mark.actor)))
  )
    return false;
  return true;
}

export async function readIdleFill(
  pages: PageReader,
  permission: ReviewPermission,
  repository: GithubRepository,
  number: number,
  readyLabel: string,
  assignment?: IdleAssignment,
) {
  const answer = await pages.page({
    operation: "JigIdleFill",
    query: QUERY,
    variables: { owner: repository.owner, name: repository.name, number },
  });
  if (!answer.ok || answerErrors(answer.value).length) return undefined;
  const issue = object(visibleRepository(answer.value, repository)?.issue);
  if (
    issue?.number !== number ||
    issue.state !== "OPEN" ||
    !expectedAssignment(issue, assignment) ||
    object(issue.subIssues)?.totalCount !== 0
  )
    return undefined;
  if (!unblocked(issue.blockedBy, repository.repositoryId)) return undefined;
  const labels = issueLabels(issue);
  const events = object(issue.timelineItems)?.nodes;
  const nativeType = object(issue.issueType)?.name;
  if (
    !labels ||
    !Array.isArray(events) ||
    (typeof nativeType !== "string" && issue.issueType !== null)
  )
    return undefined;
  if (!(await markedByWriter(events, readyLabel, permission))) return undefined;
  return { labels, type: typeof nativeType === "string" ? nativeType : null };
}
