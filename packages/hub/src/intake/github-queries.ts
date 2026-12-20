// Scope: the GitHub GraphQL queries of the trusted reader. Every query names
// the repository's stable ID beside the item, so one answer proves both which
// repository it describes and whether the item is in it.

const ACTOR = `__typename login
  ... on User { databaseId }
  ... on Bot { databaseId }
  ... on Mannequin { databaseId }
  ... on Organization { databaseId }`;

const REVIEWER = `__typename
  ... on User { login databaseId }
  ... on Bot { login databaseId }
  ... on Mannequin { login databaseId }
  ... on Team { combinedSlug }`;

/** Whether somebody of the repository wrote a comment or a review. */
const WRITER = "authorAssociation author { __typename }";

/** One page of a pull request. Each page repeats the compared commits. */
const pullQuery = (
  operation: string,
  extraPull = "",
) => `query ${operation}($owner: String!, $name: String!, $number: Int!, $threads: String, $history: String) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    pullRequest(number: $number) {
      ${extraPull}
      number title url state isDraft updatedAt additions deletions changedFiles
      headRefOid baseRefOid baseRefName mergeStateStatus reviewDecision
      author { ${ACTOR} }
      comments { totalCount }
      labels(first: 64) { nodes { name } pageInfo { hasNextPage } }
      reviewRequests(first: 64) { nodes { requestedReviewer { ${REVIEWER} } } pageInfo { hasNextPage } }
      closingIssuesReferences(first: 64) { nodes { number repository { databaseId } } pageInfo { hasNextPage } }
      reviewThreads(first: 100, after: $threads) { totalCount nodes { id isResolved comments(last: 50) { totalCount nodes { ${WRITER} } } } pageInfo { hasNextPage endCursor } }
      timelineItems(first: 100, after: $history, itemTypes: [PULL_REQUEST_REVIEW, REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT, REVIEW_DISMISSED_EVENT]) {
        nodes {
          __typename
          ... on PullRequestReview { id fullDatabaseId state submittedAt commit { oid } author { ${ACTOR} } }
          ... on ReviewRequestedEvent { id createdAt actor { ${ACTOR} } requestedReviewer { ${REVIEWER} } }
          ... on ReviewRequestRemovedEvent { id createdAt actor { ${ACTOR} } requestedReviewer { ${REVIEWER} } }
          ... on ReviewDismissedEvent { id createdAt previousReviewState actor { ${ACTOR} } review { fullDatabaseId commit { oid } author { ${ACTOR} } } }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

export const PULL_QUERY = pullQuery("JigPull");

export const PULL_READINESS_QUERY = pullQuery(
  "JigPullReadiness",
  `mergeable mergeCommit { oid }
    witnessComments: comments(first: 100) {
      nodes { body updatedAt author { __typename login } }
      pageInfo { hasNextPage }
    }
    latestOpinionatedReviews(first: 100) { nodes { id state body commit { oid } ${WRITER} } pageInfo { hasNextPage } }
    baseRef { target { oid ... on Commit {
      file(path: ".config/jig.yaml") { object { __typename ... on Blob { oid text isTruncated } } }
    } } }
    headRef { target { oid ... on Commit {
      statusCheckRollup {
        contexts(first: 100) {
          nodes {
            __typename
            ... on CheckRun {
              databaseId name title status conclusion startedAt completedAt
              isRequired(pullRequestNumber: $number) checkSuite { app { slug } }
            }
            ... on StatusContext {
              context state createdAt isRequired(pullRequestNumber: $number)
            }
          }
          pageInfo { hasNextPage }
        }
      }
    } } }`,
);

export const PULL_COMPARISON_QUERY = `query JigPullComparison($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    pullRequest(number: $number) {
      number state updatedAt headRefOid baseRefName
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
/** The open issues only, with the newest change first. */
export const OPEN_ISSUES_QUERY = listQuery(
  "JigOpenIssues",
  "issues(first: 100, after: $cursor, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC})",
  "number updatedAt labels(first: 64) { nodes { name } pageInfo { hasNextPage } }",
);

export const OPEN_PULLS_QUERY = listQuery(
  "JigOpenPulls",
  "pullRequests(first: 100, after: $cursor, states: OPEN, orderBy: {field: CREATED_AT, direction: ASC})",
);

/** A repair scan's cursor stays in creation order as open issues are edited. */
export const REPAIR_ISSUES_QUERY = listQuery(
  "JigRepairIssues",
  "issues(first: 100, after: $cursor, states: OPEN, orderBy: {field: CREATED_AT, direction: ASC})",
);
