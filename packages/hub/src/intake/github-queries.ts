// Scope: the GitHub GraphQL queries of the trusted reader. Every query names
// the repository's stable ID beside the item, so one answer proves both which
// repository it describes and whether the item is in it.

import {
  ACTOR,
  PULL_READINESS_QUERY,
  pullQuery,
} from "@jig/protocol/merge-readiness";

export const PULL_QUERY = pullQuery("JigPull");
export { PULL_READINESS_QUERY };

const pullField = "pullRequest(number: $number) {";
const [repositoryFields, pullFields] = PULL_READINESS_QUERY.slice(
  PULL_READINESS_QUERY.indexOf("repository("),
  PULL_READINESS_QUERY.lastIndexOf("}"),
).split(pullField);

export const PULL_BATCH_SIZE = 8;

/** Alias the same first page used for a single pull. Later pages keep their
 * own cursors and use the single-pull query. */
export function pullBatchQuery(numbers: readonly number[]): string {
  const fields = pullFields?.trimEnd().slice(0, -1) ?? "";
  const pulls = numbers.map(
    (number, index) =>
      `pull${index}: pullRequest(number: ${number}) {${fields
        .replaceAll("$number", String(number))
        .replaceAll(/, after: \$(threads|history)/g, "")}`,
  );
  return `query JigPullBatch($owner: String!, $name: String!) {
    ${repositoryFields}${pulls.join("\n")} }
  }`;
}

export const PULL_COMPARISON_QUERY = `query JigPullComparison($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    pullRequest(number: $number) {
      number state updatedAt headRefOid baseRefName headRefName headRepository { databaseId }
      headRef { target { oid } }
      baseRef { target { oid } }
    }
  }
}`;

export const ISSUE_QUERY = `query JigIssue($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    issue(number: $number) {
      number title url state stateReason updatedAt closedAt
      author { ${ACTOR} }
      assignees(first: 2) { nodes { login } pageInfo { hasNextPage } }
      labels(first: 64) { nodes { name } pageInfo { hasNextPage } }
      parent { number repository { databaseId } }
      blockedBy(first: 64) { nodes { number repository { databaseId } } pageInfo { hasNextPage } }
    }
  }
}`;

/** One page of a commit's checks: check runs and commit statuses. */
export const COMMIT_QUERY = `query JigCommit($owner: String!, $name: String!, $sha: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    object(oid: $sha) {
      __typename
      ... on Commit {
        oid
        statusCheckRollup {
          contexts(first: 100) {
            nodes {
              __typename
              ... on CheckRun { databaseId name status conclusion startedAt completedAt detailsUrl checkSuite { app { slug } } }
              ... on StatusContext { context state createdAt targetUrl }
            }
            pageInfo { hasNextPage }
          }
        }
      }
    }
  }
}`;

/** The commit a new branch starts from. */
export const BASE_QUERY = `query JigBase($owner: String!, $name: String!, $ref: String!) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    defaultBranchRef { name target { oid } }
    ref(qualifiedName: $ref) { target { oid } }
  }
}`;

const listQuery = (
  operation: string,
  field: string,
  selected = "number",
) => `query ${operation}($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    databaseId
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    ${field} {
      nodes { ${selected} }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

/** Every pull request, whatever its state: a closed one still has a row. */
export const PULLS_QUERY = listQuery(
  "JigPulls",
  "pullRequests(first: 100, after: $cursor, orderBy: {field: CREATED_AT, direction: ASC})",
);
export const ISSUES_QUERY = listQuery(
  "JigIssues",
  "issues(first: 100, after: $cursor, orderBy: {field: CREATED_AT, direction: ASC})",
);
/** The open issues only, with the newest change first, and the base commit
 * so direct dispatch needs no extra read when the hourly budget is spent. */
export const OPEN_ISSUES_QUERY = `query JigOpenIssues($owner: String!, $name: String!, $cursor: String, $ref: String!) {
  repository(owner: $owner, name: $name) {
    databaseId
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    defaultBranchRef { name target { oid } }
    ref(qualifiedName: $ref) { target { oid } }
    issues(first: 100, after: $cursor, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes { number updatedAt labels(first: 64) { nodes { name } pageInfo { hasNextPage } } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

export const OPEN_PULLS_QUERY = listQuery(
  "JigOpenPulls",
  "pullRequests(first: 100, after: $cursor, states: OPEN, orderBy: {field: CREATED_AT, direction: ASC})",
);

/** A repair scan's cursor stays in creation order as open issues are edited. */
export const REPAIR_ISSUES_QUERY = listQuery(
  "JigRepairIssues",
  "issues(first: 100, after: $cursor, states: OPEN, orderBy: {field: CREATED_AT, direction: ASC})",
);
