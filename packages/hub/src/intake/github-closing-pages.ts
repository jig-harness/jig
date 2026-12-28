// Scope: the rest of the issues that a pull request closes, when its first page
// does not hold the whole list. What was seen is kept, whatever cut the list
// short, unless the source is no longer this Hub's to read.
import { ok } from "../core/outcome.ts";
import type { CoverageGapReason } from "../storage/source-model.ts";
import type { Located } from "./github-locate.ts";
import { nextCursor, nodesOf } from "./graphql.ts";
import type { ReadOutcome } from "./read.ts";
import type { Json } from "./values.ts";

export const CLOSING_OPERATION = "JigPullClosing";
export const CLOSING_QUERY = `query ${CLOSING_OPERATION}($owner: String!, $name: String!, $number: Int!, $closing: String) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    pullRequest(number: $number) {
      number updatedAt
      closingIssuesReferences(first: 100, after: $closing) {
        nodes { number repository { databaseId } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

/** A pull that closes more issues than these pages hold stays partly read. */
const MAX_PAGES = 10;

/** These say nothing about whose repository it is, so the read may stand. */
const ONLY_CUTS: ReadonlySet<CoverageGapReason> = new Set([
  "unreachable",
  "server-fault",
  "breaker-open",
  "budget-exhausted",
  "budget-unavailable",
  "quota-wait",
  "local-contention",
  "deadline-passed",
  "invalid-reply",
  "incomplete-read",
]);

/** The pull with every issue it closes that GitHub shows. Asks nothing when
 * the first page says that the list ends there. */
export async function withWholeClosing(
  pull: Json,
  page: (closing: string | null) => Promise<ReadOutcome<Located>>,
): Promise<ReadOutcome<Json>> {
  const first = pull.closingIssuesReferences;
  if (nodesOf(first) && nextCursor(first) === null) return ok(pull);
  const nodes = [...(nodesOf(first) ?? [])];
  const listed = (hasNextPage: boolean) =>
    ok({
      ...pull,
      closingIssuesReferences: { nodes, pageInfo: { hasNextPage } },
    });
  const asked = new Set<string | null>();
  let cursor: string | null = null;
  // Begun anew, because the first page names no cursor to go on from.
  while (asked.size < MAX_PAGES && !asked.has(cursor)) {
    asked.add(cursor);
    const answer = await page(cursor);
    if (!answer.ok) {
      if (ONLY_CUTS.has(answer.failure.code)) break;
      return answer;
    }
    if (
      answer.value.kind === "absent" ||
      answer.value.item.updatedAt !== pull.updatedAt
    )
      break;
    const { closingIssuesReferences: list } = answer.value.item;
    const seen = nodesOf(list);
    nodes.push(...(seen ?? []));
    const next = nextCursor(list);
    if (!seen || next === undefined) break;
    if (next === null) return listed(false);
    cursor = next;
  }
  return listed(true);
}
