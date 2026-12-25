// Discover merges with no delivery. The list only selects what to read;
// the governed read of each pull request proves its merge and author.
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import { authorOf } from "./github-earlier-line.ts";
import type { GithubRepository } from "./github-reader-types.ts";
import { answerErrors, nextCursor, nodesOf } from "./graphql.ts";
import { type PageReader, type SourceAnswer, unread } from "./read.ts";
import { instantMs, itemNumber, type Json } from "./values.ts";

export function configuredMerge(pull: Json, repository: GithubRepository) {
  if (pull.state !== "MERGED" || !repository.takeOverAuthors?.length)
    return false;
  const login = authorOf(pull)?.toLowerCase();
  return repository.takeOverAuthors.some(
    (author) => author.toLowerCase() === login,
  );
}

const QUERY = `query JigMergedPulls($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    databaseId
    owner { ... on User { databaseId } ... on Organization { databaseId } }
    pullRequests(first: 100, after: $cursor, states: MERGED, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes { number mergedAt updatedAt author { __typename login } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

interface ListedMerge {
  readonly number: number;
  readonly updatedAtMs: number;
  readonly mergedAtMs: number;
  readonly author: string | undefined;
}

function readListedMerge(raw: unknown): ListedMerge | undefined {
  const item = object(raw);
  if (!item) return undefined;
  const number = itemNumber(item.number);
  const updatedAtMs = instantMs(item.updatedAt);
  const mergedAtMs = instantMs(item.mergedAt);
  if (
    number === undefined ||
    updatedAtMs === undefined ||
    mergedAtMs === undefined
  )
    return undefined;
  return {
    number,
    updatedAtMs,
    mergedAtMs,
    author: authorOf(item)?.toLowerCase(),
  };
}

export interface MergedPullPage {
  readonly pulls: readonly Pick<ListedMerge, "number" | "updatedAtMs">[];
  readonly next: string | null;
}

function recentListedMerges(
  items: readonly unknown[],
  next: string | null,
  since: number,
  enabled: Readonly<Record<string, number>>,
) {
  const pulls: MergedPullPage["pulls"][number][] = [];
  for (const raw of items) {
    const pull = readListedMerge(raw);
    if (!pull) return unread("incomplete-read");
    const { updatedAtMs, mergedAtMs, number, author } = pull;
    // Updated time is the sort key and bounds merge time even when someone
    // commented after the merge.
    if (updatedAtMs < since) return ok({ pulls, next: null });
    const enabledAt = enabled[author ?? ""];
    if (
      typeof enabledAt === "number" &&
      mergedAtMs > enabledAt &&
      mergedAtMs >= since
    )
      pulls.push({ number, updatedAtMs });
  }
  return ok({ pulls, next });
}

export async function listMergedPulls(
  pages: PageReader,
  repository: GithubRepository,
  cursor: string | null,
  since: number,
  enabled: Readonly<Record<string, number>>,
  visible: (
    answer: SourceAnswer,
    repository: GithubRepository,
  ) => Json | undefined,
) {
  const { owner, name } = repository;
  const answer = await pages.page({
    operation: "JigMergedPulls",
    query: QUERY,
    variables: { owner, name, cursor },
  });
  if (!answer.ok) return answer;
  const found = visible(answer.value, repository);
  if (!found) return unread("not-visible");
  const connection = found.pullRequests;
  const next = nextCursor(connection);
  const items = nodesOf(connection);
  if (
    next === undefined ||
    (next !== null && next === cursor) ||
    !items ||
    answerErrors(answer.value).length
  )
    return unread("incomplete-read");
  return recentListedMerges(items, next, since, enabled);
}
