// Scope: the comments of a pull request that another dispatcher line may have
// opened, read whole. That line keeps its records in them, wherever they are.
import {
  type EarlierComment,
  earlierLineOf,
  isVouched,
} from "@jig/protocol/earlier-line";
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import type { PullFollowupRecords } from "../core/pull-readiness.ts";
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import { answerErrors, members, nextCursor, wholeList } from "./graphql.ts";
import { type PageReader, type ReadOutcome, unread } from "./read.ts";
import { type Json, stableId, text } from "./values.ts";

/** A pull request with more comments than these pages hold is not judged. */
const MAX_PAGES = 20;

const COMMENTS_QUERY = `query JigPullComments($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    databaseId
    pullRequest(number: $number) {
      number
      comments(first: 100, after: $cursor) { nodes { body createdAt authorAssociation author { __typename } } pageInfo { hasNextPage endCursor } }
    }
  }
}`;

const commentsOf = (connection: unknown) =>
  wholeList(
    members(
      { ...object(connection), pageInfo: { hasNextPage: false } },
      ({ body, createdAt, authorAssociation, author }) =>
        typeof body === "string" && typeof createdAt === "string"
          ? {
              body,
              createdAt,
              vouched: isVouched(authorAssociation, object(author)?.__typename),
            }
          : undefined,
      100,
    ),
  );

/** A Hub publisher writes this mark on the issue, which can be the pull
 * request itself. A bare mention of a mark in a comment carries no authority. */
const HUB_FOLLOWUP = /^<!-- jig:followup [0-9a-f]{32} -->$/;

function recordsOf(comments: readonly EarlierComment[]): PullFollowupRecords {
  const prior = earlierLineOf(comments);
  const hub = comments.filter(({ body }) => {
    const text = body.trimEnd();
    return HUB_FOLLOWUP.test(text.slice(text.lastIndexOf("\n") + 1));
  });
  const publisherReports = hub.flatMap(({ body, vouched }) =>
    vouched ? [digestBytes(new TextEncoder().encode(body))] : [],
  );
  return {
    ...prior,
    ...(publisherReports.length ? { publisherReports } : {}),
    ...(hub.length > publisherReports.length
      ? { publisherReportUnproven: true }
      : {}),
  };
}

const needsCommentPermissions = (records: PullFollowupRecords) =>
  records.followupUnproven || records.publisherReportUnproven;

/** What the earlier line recorded on this pull request, or null when it has too
 * many comments to know. `pull` holds the first page of them, without what the
 * authors may do. They are read again where that decides. */
export async function readEarlierLine(
  pages: PageReader,
  address: Readonly<Record<string, string>>,
  repositoryId: string,
  pull: Json,
): Promise<ReadOutcome<PullFollowupRecords | null>> {
  const first = object(pull.witnessComments);
  const initial = measureLoopWork(() => {
    const known = commentsOf(first);
    return known ? recordsOf(known) : undefined;
  });
  if (!initial) return unread("incomplete-read");
  const line = initial;
  if (
    object(first?.pageInfo)?.hasNextPage === false &&
    !needsCommentPermissions(line)
  )
    return ok(line);
  const number = Number(pull.number);
  const comments: EarlierComment[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = await pages.page({
      operation: "JigPullComments",
      query: COMMENTS_QUERY,
      variables: { ...address, number, cursor },
    });
    if (!answer.ok) return answer;
    const step = measureLoopWork(() => {
      const repository = object(object(answer.value.data)?.repository);
      const found = object(repository?.pullRequest);
      const next = nextCursor(found?.comments);
      const more = commentsOf(found?.comments);
      if (
        answerErrors(answer.value).length ||
        // The name may belong to another repository by now.
        stableId(repository?.databaseId) !== repositoryId ||
        found?.number !== number ||
        !more ||
        next === undefined
      )
        return { kind: "done" as const, outcome: unread("incomplete-read") };
      comments.push(...more);
      if (next === null)
        return { kind: "done" as const, outcome: ok(recordsOf(comments)) };
      return { kind: "next" as const, cursor: next };
    });
    if (step.kind === "done") return step.outcome;
    cursor = step.cursor;
  }
  return ok(null);
}

/** Who opened the pull request, as GitHub writes the name in its REST answers.
 * A person can have the login that an app shows without `[bot]`. */
export function authorOf(pull: Json): string | undefined {
  const author = object(pull.author);
  const login = text(author?.login, 100);
  return login && author?.__typename === "Bot" ? `${login}[bot]` : login;
}
