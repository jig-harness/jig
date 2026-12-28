import { MERGE_COMPARISON_FIELDS } from "./github-readiness.ts";
// Scope: the GitHub GraphQL queries of the trusted reader. Every query names
// the repository's stable ID beside the item, so one answer proves both which
// repository it describes and whether the item is in it.

import {
  ACTOR,
  checkRollup,
  pullQuery,
  pullReadinessQuery,
} from "@jig/protocol/merge-readiness";
import { PRIORITIES_RECORD } from "./github-priorities-record.ts";
import { ISSUE_FIELD_VALUES, PRIORITY_POLICY } from "./github-priority.ts";

/** What the Hub reads of a comment beyond the shared query. `ownFields` in
 * github-readiness.ts keeps each of these out of the shared fingerprint. */
const THREAD_COMMENT =
  " id createdAt reviewActor: author { __typename login ... on User { databaseId } } pullRequestReview { state commit { oid } } path line originalLine";

const ASSIGNEES =
  "assignees(first: 64) { nodes { login } pageInfo { hasNextPage } }";

const RELATED_ISSUE = "number repository { databaseId }";
const issueRelations = (limit: number) => `
  parent { ${RELATED_ISSUE} }
  blockedBy(first: ${limit}) { nodes { ${RELATED_ISSUE} } pageInfo { hasNextPage } }
`;

/** The branch and the text say which Hub opened the pull request. */
export const PULL_QUERY = pullQuery(
  "JigPull",
  `createdAt headRefName headRepository { databaseId } body mergeable
    baseRef { target { oid } } ${MERGE_COMPARISON_FIELDS.replace("baseRefOid ", "")}
    ${ASSIGNEES}`,
  THREAD_COMMENT,
);

/** The checks of the base branch's tip, read with the pull so that they need no
 * delivery of their own. Its alias keeps them out of the shared fingerprint. */
const BASE_CHECKS = `baseChecksRef: baseRef { target { ... on Commit {
  ${checkRollup("$baseChecks", "baseRef")}
} } } `;

/** What the shared query leaves out of the reviewer's summaries: the ID of each
 * comment, its author's number, and the texts of the reviews. */
const SUMMARIES = `summaryComments: comments(first: 100) {
  nodes { id createdAt author { __typename login ... on User { databaseId } } }
}
reviewBodies: reviews(last: 50) { nodes { id body } } `;
export const PULL_READINESS_QUERY = pullReadinessQuery(
  THREAD_COMMENT,
  `${BASE_CHECKS}${SUMMARIES}${MERGE_COMPARISON_FIELDS.replace("baseRefOid ", "")} ${ASSIGNEES} `,
  ", $checks: String, $baseChecks: String",
).replace(
  "databaseId nameWithOwner",
  "databaseId nameWithOwner defaultBranchRef { name }",
);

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

export const EPIC_SUMMARY = "subIssuesSummary { total completed }";

export const ISSUE_QUERY = `query JigIssue($owner: String!, $name: String!, $number: Int!, $policy: String!) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    ${PRIORITY_POLICY}
    issue(number: $number) {
      number title url state stateReason updatedAt closedAt
      issueType { name }
      ${EPIC_SUMMARY}
      author { ${ACTOR} }
      ${ASSIGNEES}
      labels(first: 64) { nodes { name } pageInfo { hasNextPage } }
      ${ISSUE_FIELD_VALUES}
      ${issueRelations(64)}
      closedByPullRequestsReferences(first: 64, includeClosedPrs: false) {
        nodes { number state repository { databaseId } } pageInfo { hasNextPage }
      }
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

/** The commit a new branch starts from, along with `.config/jig.yaml` and
 * the priorities record. */
export const BASE_QUERY = `query JigBase($owner: String!, $name: String!, $ref: String!, $policy: String!, $priorities: String!) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    defaultBranchRef { name target { oid } }
    ref(qualifiedName: $ref) { target { oid } }
    ${PRIORITY_POLICY}
    ${PRIORITIES_RECORD}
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
export const OPEN_ISSUES_QUERY = `query JigOpenIssues($owner: String!, $name: String!, $cursor: String, $ref: String!, $policy: String!, $priorities: String!) {
  repository(owner: $owner, name: $name) {
    databaseId
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    defaultBranchRef { name target { oid } }
    ref(qualifiedName: $ref) { target { oid } }
    ${PRIORITY_POLICY}
    ${PRIORITIES_RECORD}
    issues(first: 100, after: $cursor, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes {
        number updatedAt issueType { name } ${EPIC_SUMMARY}
        labels(first: 64) { nodes { name } pageInfo { hasNextPage } }
        ${ISSUE_FIELD_VALUES}
        ${issueRelations(16)}
      }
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
