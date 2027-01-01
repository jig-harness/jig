// Scope: the comments of a pull request that another dispatcher line may have
// opened, read whole. That line keeps its records in them, wherever they are.
import {
  type AuthoredComment,
  claimsFollowup,
  type EarlierComment,
  earlierLineOf,
  vouchedComments,
} from "@jig/protocol/earlier-line";
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import type { PullFollowupRecords } from "../core/pull-readiness.ts";
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import { readPermission } from "./github-review-permission.ts";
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
      comments(first: 100, after: $cursor) { nodes { body createdAt author { __typename login ... on User { databaseId } } } pageInfo { hasNextPage endCursor } }
    }
  }
}`;

const commentsOf = (connection: unknown) =>
  wholeList(
    members(
      { ...object(connection), pageInfo: { hasNextPage: false } },
      ({ body, createdAt, author: shown }): AuthoredComment | undefined => {
        if (typeof body !== "string" || typeof createdAt !== "string")
          return undefined;
        const { __typename: kind, databaseId: id, login } = object(shown) ?? {};
        return { body, createdAt, author: { kind, id, login } };
      },
      100,
    ),
  );

/** A Hub publisher writes this mark on the issue, which can be the pull
 * request itself. A bare mention of a mark in a comment carries no authority. */
const HUB_FOLLOWUP = /^<!-- jig:followup [0-9a-f]{32} -->$/;

function reportsFollowup(body: string): boolean {
  const text = body.trimEnd();
  return HUB_FOLLOWUP.test(text.slice(text.lastIndexOf("\n") + 1));
}

const isMarked = (body: string) =>
  claimsFollowup(body) || reportsFollowup(body);

function recordsOf(comments: readonly EarlierComment[]): PullFollowupRecords {
  const prior = earlierLineOf(comments);
  const hub = comments.filter(({ body }) => reportsFollowup(body));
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

const isMerged = (pull: Json) => pull.state === "MERGED";

/** Whether the first page tells all: it is the only one, and no author on it
 * decides anything. A follow-up is owed only after the merge, so nobody is
 * asked about one before. */
const tellsAll = (pull: Json, known: readonly AuthoredComment[]) =>
  object(object(pull.witnessComments)?.pageInfo)?.hasNextPage === false &&
  !(isMerged(pull) && known.some(({ body }) => isMarked(body)));

const unasked = (comments: readonly AuthoredComment[]) =>
  recordsOf(comments.map((comment) => ({ ...comment, vouched: false })));

/** The records, once GitHub has said which authors of a marked comment can
 * write. A permission that cannot be read never counts as one. Where it could
 * still decide, the read fails, so that the pull request is read again. */
async function provenRecords(
  pages: PageReader,
  repositoryId: string,
  pull: Json,
  comments: readonly AuthoredComment[],
): Promise<ReadOutcome<PullFollowupRecords>> {
  if (!isMerged(pull)) return measureLoopWork(() => ok(unasked(comments)));
  let failure: ReturnType<typeof unread> | undefined;
  const judged = await vouchedComments(comments, isMarked, async (login) => {
    const answer = await readPermission(pages, repositoryId, login);
    if (answer.ok) return answer.value.data;
    failure ??= answer;
    return undefined;
  });
  // The questions above are a wait. Only what follows them is loop work.
  return measureLoopWork(() => {
    const records = recordsOf(judged.comments);
    const isOpen =
      !records.followedUp &&
      (records.followupUnproven || records.publisherReportUnproven);
    return judged.isUnread && isOpen
      ? (failure ?? unread("incomplete-read"))
      : ok(records);
  });
}

/** What the earlier line recorded on this pull request, or null when it has too
 * many comments to know. `pull` holds the first page of them, without their
 * authors. They are read again where those decide. */
export async function readEarlierLine(
  pages: PageReader,
  address: Readonly<Record<string, string>>,
  repositoryId: string,
  pull: Json,
): Promise<ReadOutcome<PullFollowupRecords | null>> {
  const known = commentsOf(pull.witnessComments);
  if (!known) return unread("incomplete-read");
  if (tellsAll(pull, known)) return ok(unasked(known));
  const number = Number(pull.number);
  const comments: AuthoredComment[] = [];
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
        return unread("incomplete-read");
      comments.push(...more);
      return next;
    });
    if (step === null)
      return await provenRecords(pages, repositoryId, pull, comments);
    if (typeof step !== "string") return step;
    cursor = step;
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
