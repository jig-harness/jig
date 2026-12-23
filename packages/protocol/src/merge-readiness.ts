// Scope: the GitHub evidence compared by the governed Hub reader and host
// publisher. The host may send only against the same authoritative snapshot.
import { canonicalDigest } from "./effect-journal.ts";

export const ACTOR = `__typename login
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

/** The one part that needs access to issues. */
const CLOSING_ISSUES =
  "closingIssuesReferences(first: 64) { nodes { number repository { databaseId } } pageInfo { hasNextPage } }";

/** One page of a pull request. Each page repeats the compared commits. */
export const pullQuery = (
  operation: string,
  extraPull = "",
  extraThreadComment = "",
  extraVariables = "",
) => `query ${operation}($owner: String!, $name: String!, $number: Int!, $threads: String, $history: String${extraVariables}) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    pullRequest(number: $number) {
      ${extraPull}
      number title url state isDraft updatedAt mergedAt additions deletions changedFiles
      mergeCommit { oid parents(first: 2) { nodes { oid } } }
      headRefOid baseRefOid baseRefName mergeStateStatus reviewDecision
      author { ${ACTOR} }
      comments { totalCount }
      labels(first: 64) { nodes { name } pageInfo { hasNextPage } }
      reviewRequests(first: 64) { nodes { requestedReviewer { ${REVIEWER} } } pageInfo { hasNextPage } }
      ${CLOSING_ISSUES}
      reviewThreads(first: 100, after: $threads) { totalCount nodes { id isResolved comments(last: 50) { totalCount nodes { ${WRITER}${extraThreadComment} } } } pageInfo { hasNextPage endCursor } }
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

/** The same check fields are used when gathering and rechecking a page. */
export function checkRollup(after: string, ref: "headRef" | "baseRef") {
  const head = ref === "headRef";
  const required = head ? "isRequired(pullRequestNumber: $number)" : "";
  return `statusCheckRollup {
    contexts(first: 100, after: ${after}) {
      nodes {
        __typename
        ... on CheckRun {
          ${head ? "databaseId name title" : "name"} status conclusion startedAt completedAt
          ${required} checkSuite { app { slug } }
        }
        ... on StatusContext { context state createdAt ${required} }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;
}

export const pullReadinessQuery = (
  extraThreadComment = "",
  extraPull = "",
  extraVariables = ", $checks: String",
) =>
  pullQuery(
    "JigPullReadiness",
    `${extraPull}mergeable headRefName headRepository { databaseId }
    witnessComments: comments(first: 100) {
      nodes { body createdAt updatedAt author { __typename login } }
      pageInfo { hasNextPage }
    }
    latestOpinionatedReviews(first: 100) { nodes { id state body commit { oid } ${WRITER} } pageInfo { hasNextPage } }
    baseRef { target { oid ... on Commit {
      file(path: ".config/jig.yaml") { object { __typename ... on Blob { oid text isTruncated } } }
    } } }
    headTreeRef: headRef { target { oid ... on Commit { tree { oid } } } }
    headRef { target { oid ... on Commit {
      ${checkRollup("$checks", "headRef")}
    } } }`,
    extraThreadComment,
    extraVariables,
  );

export const PULL_READINESS_QUERY = pullReadinessQuery();

/** What the publisher reads before it merges. The merge App has no access to
 * issues, and the fingerprint does not cover them or the repository's allowed
 * merge methods. */
export const MERGE_SEND_QUERY = PULL_READINESS_QUERY.replace(
  "databaseId nameWithOwner",
  "databaseId nameWithOwner mergeCommitAllowed squashMergeAllowed",
).replace(CLOSING_ISSUES, "");

const FIELDS = [
  "number",
  "state",
  "isDraft",
  "headRefOid",
  "baseRefName",
  "baseRef",
  "mergeable",
  "mergeStateStatus",
  "reviewDecision",
  "labels",
  "reviewRequests",
  "reviewThreads",
  "timelineItems",
  "witnessComments",
  "headRef",
] as const;

function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

/** The request budget for one pull's pages, including any check recheck. */
export const MAX_PULL_READ_REQUESTS = 20;
export const PULL_CHECK_REPLAY_OPERATION = "JigPullCheckReplay";

export interface PullCheckPage {
  readonly ref: "headRef" | "baseRef";
  readonly cursor: string | null;
  readonly contexts: unknown;
}

/** Compare check data and the next-page boundary. GitHub's terminal cursor
 * has no bearing on whether the check list is whole. */
export function checkPageEvidence(value: unknown): string | undefined {
  const contexts = object(value);
  const page = object(contexts?.pageInfo);
  if (!Array.isArray(contexts?.nodes)) return undefined;
  if (page?.hasNextPage === false)
    return JSON.stringify([contexts.nodes, null]);
  if (
    page?.hasNextPage === true &&
    typeof page.endCursor === "string" &&
    page.endCursor !== ""
  )
    return JSON.stringify([contexts.nodes, page.endCursor]);
  return undefined;
}

const targetOf = (ref: unknown) => object(object(ref)?.target);

const REPLAY_FIELDS = [
  "number",
  "state",
  "isDraft",
  "updatedAt",
  "headRefOid",
  "baseRefName",
] as const;

/** Re-read both check connections together. Each gathering request contributes
 * at most two aliases with 100 check nodes each. Reserving one request for
 * this query bounds it at 3,800 check nodes, plus their suites and apps. */
export function pullCheckReplay(
  pull: Readonly<Record<string, unknown>>,
  pages: readonly PullCheckPage[],
) {
  const fields = pages.map(
    (
      { ref },
      index,
    ) => `checkPage${index}: ${ref} { target { oid ... on Commit {
      ${checkRollup(`$check${index}`, ref)}
    } } }`,
  );
  const declarations = pages.map((_, index) => `$check${index}: String`);
  const query = `query ${PULL_CHECK_REPLAY_OPERATION}(
    $owner: String!, $name: String!, $number: Int!, ${declarations.join(", ")}
  ) {
    repository(owner: $owner, name: $name) {
      databaseId nameWithOwner
      owner { ... on User { databaseId } ... on Organization { databaseId } }
      pullRequest(number: $number) {
        ${REPLAY_FIELDS.join(" ")}
        baseRef { target { oid } }
        ${fields.join("\n")}
      }
    }
  }`;
  const base = targetOf(pull.baseRef)?.oid;
  return {
    query,
    variables: Object.fromEntries(
      pages.map(({ cursor }, index) => [`check${index}`, cursor]),
    ),
    compare(value: unknown): "same" | "changed" | "incomplete" {
      const current = object(value);
      if (!current) return "incomplete";
      if (
        REPLAY_FIELDS.some((field) => current[field] !== pull[field]) ||
        targetOf(current.baseRef)?.oid !== base
      )
        return "changed";
      for (const [index, { ref, contexts }] of pages.entries()) {
        const target = targetOf(current[`checkPage${index}`]);
        const evidence = checkPageEvidence(
          object(target?.statusCheckRollup)?.contexts,
        );
        if (evidence === undefined) return "incomplete";
        const commit = ref === "headRef" ? pull.headRefOid : base;
        if (target?.oid !== commit || evidence !== checkPageEvidence(contexts))
          return "changed";
      }
      return "same";
    },
  };
}

/** Older publishers asked for hasNextPage but did not ask for a check cursor. */
function headEvidence(value: unknown): unknown {
  const head = object(value);
  const target = object(head?.target);
  const rollup = object(target?.statusCheckRollup);
  const contexts = object(rollup?.contexts);
  const pageInfo = object(contexts?.pageInfo);
  if (!pageInfo || !("endCursor" in pageInfo)) return value;
  const { endCursor: _cursor, ...page } = pageInfo;
  return {
    ...head,
    target: {
      ...target,
      statusCheckRollup: {
        ...rollup,
        contexts: { ...contexts, pageInfo: page },
      },
    },
  };
}

/** `baseRef` carries the merge policy. `headTreeRef` supplies file modes to
 * the Hub outside the shared fingerprint used by older publishers. */
export function mergeReadFingerprint(pull: Readonly<Record<string, unknown>>) {
  const evidence: Readonly<Record<string, unknown>> = {
    ...pull,
    headRef: headEvidence(pull.headRef),
  };
  return canonicalDigest(FIELDS.map((field) => evidence[field] ?? null));
}
