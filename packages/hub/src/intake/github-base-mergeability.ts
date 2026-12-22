import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import {
  MERGEABILITY_PAGE,
  type MergeabilityAnswer,
} from "../storage/base-mergeability.ts";
import { mergeableStateOf } from "./github-facts.ts";
import { answerErrors } from "./graphql.ts";
import { type PageReader, type SourceAnswer, unread } from "./read.ts";
import { commitSha, itemNumber, type Json, text } from "./values.ts";

export async function readBaseMergeability(
  pages: PageReader,
  address: { readonly owner: string; readonly name: string },
  numbers: readonly number[],
  visible: (page: SourceAnswer) => Json | undefined,
) {
  if (
    numbers.length > MERGEABILITY_PAGE ||
    numbers.some((number) => itemNumber(number) === undefined)
  )
    return unread("outside-scope");
  if (numbers.length === 0) return ok([]);
  // The upper bound is 50 pulls, each with fixed scalar fields and one
  // base ref. No connections or per-pull lookups are needed.
  const aliases = numbers.map(
    (number, index) =>
      `p${index}: pullRequest(number: ${number}) {
          number state headRefOid baseRefName mergeable mergeStateStatus
          baseRef { target { oid } }
        }`,
  );
  const page = await pages.page({
    operation: "JigBaseMergeability",
    query: `query JigBaseMergeability($owner: String!, $name: String!) {
          repository(owner: $owner, name: $name) {
            databaseId
            owner { ... on User { databaseId } ... on Organization { databaseId } }
            ${aliases.join("\n")}
          }
          rateLimit { cost remaining resetAt }
        }`,
    variables: address,
  });
  if (!page.ok) return page;
  const found = visible(page.value);
  if (!found) return unread("not-visible");
  const failed = new Set(answerErrors(page.value).map(({ path }) => path[1]));
  return ok(
    numbers.map((number, index): MergeabilityAnswer | "closed" | null => {
      const alias = `p${index}`;
      const pull = object(found[alias]);
      if (!pull || pull.number !== number || failed.has(alias)) return null;
      if (pull.state === "CLOSED" || pull.state === "MERGED") return "closed";
      const base = commitSha(object(object(pull.baseRef)?.target)?.oid);
      const head = commitSha(pull.headRefOid);
      const ref = text(pull.baseRefName, 255);
      if (!base || !head || !ref || pull.state !== "OPEN") return null;
      const state =
        pull.mergeable === "MERGEABLE" || pull.mergeable === "CONFLICTING"
          ? mergeableStateOf(pull)
          : "unknown";
      return { number, base, head, ref, state };
    }),
  );
}
