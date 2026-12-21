// Scope: the comments of a pull request that another dispatcher line may have
// opened, read whole. That line keeps its records in them, wherever they are.
import { type EarlierLine, earlierLineOf } from "@jig/protocol/earlier-line";
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import { answerErrors, members, nextCursor, wholeList } from "./graphql.ts";
import { type PageReader, type ReadOutcome, unread } from "./read.ts";
import type { Json } from "./values.ts";

/** A pull request with more comments than these pages hold is not judged. */
const MAX_PAGES = 20;

const COMMENTS_QUERY = `query JigPullComments($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      comments(first: 100, after: $cursor) { nodes { body } pageInfo { hasNextPage endCursor } }
    }
  }
}`;

const bodiesOf = (connection: unknown) =>
  wholeList(
    members(
      { ...object(connection), pageInfo: { hasNextPage: false } },
      ({ body }) => (typeof body === "string" ? body : undefined),
      100,
    ),
  );

/** What the earlier line recorded on this pull request, or null when it has too
 * many comments to know. `pull` holds the first page of them. */
export async function readEarlierLine(
  pages: PageReader,
  address: Readonly<Record<string, string>>,
  pull: Json,
): Promise<ReadOutcome<EarlierLine | null>> {
  const first = object(pull.witnessComments);
  const known = bodiesOf(first);
  if (!known) return unread("incomplete-read");
  if (object(first?.pageInfo)?.hasNextPage === false)
    return ok(earlierLineOf(known));
  const number = Number(pull.number);
  const bodies: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = await pages.page({
      operation: "JigPullComments",
      query: COMMENTS_QUERY,
      variables: { ...address, number, cursor },
    });
    if (!answer.ok) return answer;
    const found = object(
      object(object(answer.value.data)?.repository)?.pullRequest,
    );
    const next = nextCursor(found?.comments);
    const more = bodiesOf(found?.comments);
    if (
      answerErrors(answer.value).length ||
      found?.number !== number ||
      !more ||
      next === undefined
    )
      return unread("incomplete-read");
    bodies.push(...more);
    if (next === null) return ok(earlierLineOf(bodies));
    cursor = next;
  }
  return ok(null);
}
