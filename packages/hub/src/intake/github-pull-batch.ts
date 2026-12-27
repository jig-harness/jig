// Scope: the first readiness page of a bounded set of pulls in one repository.
import { PULL_READINESS_QUERY } from "./github-queries.ts";
import { object } from "../server/wire.ts";
import { answerErrors } from "./graphql.ts";
import type { CoverageGapReason } from "../storage/source-model.ts";
import { type SourcePage, unread } from "./read.ts";

const pullField = "pullRequest(number: $number) {";
const [repositoryFields, pullFields] = PULL_READINESS_QUERY.slice(
  PULL_READINESS_QUERY.indexOf("repository("),
  PULL_READINESS_QUERY.lastIndexOf("}"),
).split(pullField);

export const PULL_BATCH_SIZE = 8;

/** These errors can leave an object in the response with fields cut short. */
export function pullQueryFailure(page: SourcePage, field: string) {
  if (field !== "pullRequest") return undefined;
  const types = answerErrors(page).map(({ type }) => type);
  if (types.includes("RESOURCE_LIMIT")) return unread("incomplete-read");
  if (
    types.includes("INTERNAL_SERVER_ERROR") ||
    types.includes("SERVICE_UNAVAILABLE")
  )
    return unread("server-fault");
  return undefined;
}

/** A smaller query may fit where the whole batch failed. */
export const BATCH_RETRY: readonly CoverageGapReason[] = [
  "invalid-reply",
  "deadline-passed",
  "server-fault",
];

/** Alias the same first page used for a single pull. Later pages keep their
 * own cursors and use the single-pull query. */
export function pullBatchQuery(numbers: readonly number[]): string {
  const fields = pullFields?.trimEnd().slice(0, -1) ?? "";
  const pulls = numbers.map(
    (number, index) =>
      `pull${index}: pullRequest(number: ${number}) {${fields
        .replaceAll("$number", String(number))
        .replaceAll(/, after: \$(threads|history|checks|baseChecks)/g, "")}`,
  );
  return `query JigPullBatch($owner: String!, $name: String!) {
    ${repositoryFields}${pulls.join("\n")} }
  }`;
}

/** Give the single-item reader the requested alias and the errors that apply
 * to it. An error on the repository or the whole query applies to every item. */
export function pullPage(page: SourcePage, index: number): SourcePage {
  const alias = `pull${index}`;
  const repository = object(object(page.data)?.repository);
  if (!repository) return page;
  const errors = answerErrors(page).flatMap(({ path, type }) => {
    const [root, field, ...rest] = path;
    if (root === "repository" && field === alias)
      return [
        {
          path: [root, "pullRequest", ...rest],
          type,
        },
      ];
    if (
      root === "repository" &&
      typeof field === "string" &&
      /^pull\d+$/.test(field)
    )
      return [];
    return [{ path, type }];
  });
  return {
    ...page,
    data: { repository: { ...repository, pullRequest: repository[alias] } },
    errors,
  };
}
