// Scope: paginated inventory of GitHub issues and pull requests.
import { ok } from "../core/outcome.ts";
import type { InventoryScope } from "../storage/source-model.ts";
import { object } from "../server/wire.ts";
import { visibleRepository } from "./github-base.ts";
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
  unread,
} from "./read.ts";
import { itemNumber } from "./values.ts";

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
  openOnly = false,
): Promise<ReadOutcome<InventoryAnswer>> {
  const { operation, query, field } = (openOnly ? OPEN_LISTS : LISTS)[kind];
  const variables = { owner: repository.owner, name: repository.name, cursor };
  const answer = await pages.page({ operation, query, variables });
  if (!answer.ok) return answer;
  const enclosing = visibleRepository(answer.value, repository);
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
