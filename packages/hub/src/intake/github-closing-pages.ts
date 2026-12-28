// Scope: the rest of the issues that a pull request closes, when its first page
// does not hold the whole list. What was seen is kept, whatever cut the list
// short, unless the source is no longer this Hub's to read.
import { ok } from "../core/outcome.ts";
import type { CoverageGapReason } from "../storage/source-model.ts";
import type { Located } from "./github-locate.ts";
import { nextCursor, nodesOf } from "./graphql.ts";
import { type ReadOutcome, unread } from "./read.ts";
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

/** The list on a further page, or nothing where the pages break off. */
function furtherList(
  answer: ReadOutcome<Located>,
  { updatedAt }: Json,
): ReadOutcome<unknown> {
  if (!answer.ok)
    return ONLY_CUTS.has(answer.failure.code) ? ok(undefined) : answer;
  if (answer.value.kind === "absent") return unread("source-moved");
  const { item } = answer.value;
  // Another edition of an open pull: what the first one showed still blocks.
  return ok(
    item.updatedAt === updatedAt ? item.closingIssuesReferences : undefined,
  );
}

/** The pull with every issue it closes that GitHub shows. Asks nothing when
 * the first page says that the list ends there, or when the pull is not open:
 * only an open one can still land with what it closes. */
export async function withWholeClosing(
  pull: Json,
  page: (closing: string | null) => Promise<ReadOutcome<Located>>,
): Promise<ReadOutcome<Json>> {
  const first = pull.closingIssuesReferences;
  const isWhole = nodesOf(first) && nextCursor(first) === null;
  if (isWhole || pull.state !== "OPEN") return ok(pull);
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
    const list = furtherList(await page(cursor), pull);
    if (!list.ok) return list;
    const seen = nodesOf(list.value);
    nodes.push(...(seen ?? []));
    const next = nextCursor(list.value);
    if (!seen || next === undefined) break;
    if (next === null) return listed(false);
    cursor = next;
  }
  return listed(true);
}
