/**
 * An active or thread-parked open pull request's diff review comments and its
 * details page (review threads with each thread's root comment id, and closing
 * issue references) (`world-reader.ts`): kept in the hub's copy so enrolled
 * hosts can read parked review threads without querying the forge.
 */
import { ok } from "../../shared/outcome.ts";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import type { JsonValue } from "./operations.ts";
import type { OutboundOutcome } from "./outbound.ts";
import { record, reviewCommentFact } from "./world-facts.ts";
import { connection } from "./world-linear.ts";
import type { FactWrite } from "./world-operations.ts";

const PAGE = 50;
/** The most closing references a details read takes; a pull request that closes more holds them as incomplete. */
const CLOSING = 100;

export const THREADS = `query HubWorldThreads($owner: String!, $repo: String!, $number: Int!, $after: String, $first: Boolean!) {
  rateLimit { cost }
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: ${PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id isResolved comments(first: 1) { nodes { databaseId } } }
      }
      closingIssuesReferences(first: ${CLOSING}) @include(if: $first) {
        pageInfo { hasNextPage }
        nodes { number repository { nameWithOwner } }
      }
    }
  }
}`;

const invalid = (reason: string) => ({
  ok: false as const,
  failure: outboundFailure("invalid", reason),
});

/**
 * The issues a pull request closes, as `closing`: each issue's number and
 * repository, and whether one page held them all; null when they do not read.
 */
function closingFact(value: unknown): Omit<FactWrite, "version"> | null {
  const page = record(value);
  const more = record(page?.pageInfo)?.hasNextPage;
  if (!Array.isArray(page?.nodes) || typeof more !== "boolean") return null;
  const refs: { number: number; repository: string }[] = [];
  for (const node of page.nodes) {
    const number = record(node)?.number;
    const repository = record(record(node)?.repository)?.nameWithOwner;
    if (
      typeof number !== "number" ||
      typeof repository !== "string" ||
      repository === ""
    )
      return null;
    refs.push({ number, repository });
  }
  return { fact: "closing", value: { refs, complete: !more } };
}

/**
 * The value of one `thread:<id>` fact from a `HubWorldThreads` node: whether
 * it is resolved, and its first comment's REST database id when the query
 * returned `comments`.
 */
function threadValue(
  node: Record<string, unknown>,
): OutboundOutcome<JsonValue> {
  if (typeof node.isResolved !== "boolean")
    return invalid("the hub's thread page contains an unreadable thread");
  if (node.comments === undefined) return ok({ resolved: node.isResolved });
  const nodes = record(node.comments)?.nodes;
  if (!Array.isArray(nodes))
    return invalid(
      "the hub's thread page contains an unreadable thread comment list",
    );
  if (nodes.length === 0)
    return ok({ resolved: node.isResolved, rootCommentId: null });
  const dbId = record(nodes[0])?.databaseId;
  if (
    dbId !== null &&
    (typeof dbId !== "number" || !Number.isSafeInteger(dbId) || dbId <= 0)
  )
    return invalid(
      "the hub's thread page contains an unreadable thread root comment id",
    );
  return ok({ resolved: node.isResolved, rootCommentId: dbId });
}

/**
 * One page of a details read: each review thread with whether it is resolved
 * and its root comment id, the issues the pull request closes when it is the
 * `first`, and the next page's cursor.
 */
export function threadPage(
  body: unknown,
  first: boolean,
  version: number,
): OutboundOutcome<{ facts: FactWrite[]; next: string | null }> {
  const pullRequest = record(record(record(body)?.repository)?.pullRequest);
  const facts: FactWrite[] = [];
  if (first) {
    const closing = closingFact(pullRequest?.closingIssuesReferences);
    if (closing === null)
      return invalid("the hub's closing references do not read");
    facts.push({ ...closing, version });
  }
  const result = connection(pullRequest?.reviewThreads);
  if (!result.ok) return result;
  for (const value of result.value.nodes) {
    const node = record(value);
    if (typeof node?.id !== "string")
      return invalid("the hub's thread page contains an unreadable thread");
    const parsed = threadValue(node);
    if (!parsed.ok) return parsed;
    facts.push({ fact: `thread:${node.id}`, value: parsed.value, version });
  }
  return ok({ facts, next: result.value.next });
}

/**
 * Adds an active or thread-parked open pull request's review comments to
 * `facts` when they all fit under `maxFacts` beside the rest, and
 * `"reviewComment:"` to `replaces` either way; other pull requests or those
 * over the cap record `reviewCommentsHeld: false` and hold no
 * `reviewComment:*` facts so stale comments are dropped and readers fall back
 * to the forge.
 */
export function withReviewComments(
  facts: Map<string, FactWrite>,
  rows: readonly unknown[],
  keep: boolean,
  maxFacts: number,
  replaces: string[],
  version: number,
  keepNewest: (facts: Map<string, FactWrite>, fact: FactWrite) => void,
): OutboundOutcome<void> {
  replaces.push("reviewComment:");
  if (!keep) {
    facts.set("reviewCommentsHeld", {
      fact: "reviewCommentsHeld",
      value: false,
      version,
    });
    return ok(undefined);
  }
  const comments: FactWrite[] = [];
  for (const row of rows) {
    const fact = reviewCommentFact(row);
    if (fact === null)
      return invalid(
        "the hub's pull request review comments contain an unreadable row",
      );
    comments.push(fact);
  }
  const fits = facts.size + comments.length + 1 <= maxFacts;
  facts.set("reviewCommentsHeld", {
    fact: "reviewCommentsHeld",
    value: fits,
    version,
  });
  if (fits) for (const fact of comments) keepNewest(facts, fact);
  return ok(undefined);
}
