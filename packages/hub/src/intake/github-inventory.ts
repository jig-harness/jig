// The complete pull and issue inventory and the open-item repair listings.
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import type { InventoryScope } from "../storage/source-model.ts";
import type { GithubRepository } from "./github-reader-types.ts";
import {
  ISSUES_QUERY,
  OPEN_PULLS_QUERY,
  PULLS_QUERY,
  REPAIR_ISSUES_QUERY,
} from "./github-queries.ts";
import { answerErrors, nextCursor, nodesOf } from "./graphql.ts";
import {
  type InventoryAnswer,
  type PageReader,
  type ReadOutcome,
  type SourceAnswer,
  unread,
} from "./read.ts";
import { itemNumber, type Json } from "./values.ts";

const LISTS = {
  pulls: { operation: "JigPulls", query: PULLS_QUERY, field: "pullRequests" },
  issues: { operation: "JigIssues", query: ISSUES_QUERY, field: "issues" },
} as const;

const OPEN_LISTS = {
  pulls: {
    operation: "JigOpenPulls",
    query: OPEN_PULLS_QUERY,
    field: "pullRequests",
  },
  issues: {
    operation: "JigRepairIssues",
    query: REPAIR_ISSUES_QUERY,
    field: "issues",
  },
} as const;

export async function listItems(
  { pages, repository }: { pages: PageReader; repository: GithubRepository },
  kind: InventoryScope["kind"],
  cursor: string | null,
  openOnly: boolean | undefined,
  visible: (
    answer: SourceAnswer,
    repository: GithubRepository,
  ) => Json | undefined,
): Promise<ReadOutcome<InventoryAnswer>> {
  const { operation, query, field } = (openOnly ? OPEN_LISTS : LISTS)[kind];
  const { owner, name } = repository;
  const variables = { owner, name, cursor };
  const answer = await pages.page({ operation, query, variables });
  if (!answer.ok) return answer;
  const enclosing = visible(answer.value, repository);
  if (!enclosing) return unread("not-visible");
  const list = enclosing[field];
  const next = nextCursor(list);
  const numbers = nodesOf(list)?.map((node) =>
    itemNumber(object(node)?.number),
  );
  // A member this answer hides could be any item, so the page is not whole.
  const whole =
    answerErrors(answer.value).length === 0 && !numbers?.includes(undefined);
  const { authorityGeneration } = answer.value;
  return whole && numbers && next !== undefined
    ? ok({ authorityGeneration, presentIds: numbers.map(String), next })
    : unread("incomplete-read");
}
