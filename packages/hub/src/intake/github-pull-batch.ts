// Scope: the first readiness page of a bounded set of pulls in one repository.
import { PULL_READINESS_QUERY } from "@jig/protocol/merge-readiness";
import { object } from "../server/wire.ts";
import { answerErrors } from "./graphql.ts";
import type { SourcePage } from "./read.ts";

const pullField = "pullRequest(number: $number) {";
const [repositoryFields, pullFields] = PULL_READINESS_QUERY.slice(
  PULL_READINESS_QUERY.indexOf("repository("),
  PULL_READINESS_QUERY.lastIndexOf("}"),
).split(pullField);

export const PULL_BATCH_SIZE = 8;

/** Alias the same first page used for a single pull. Later pages keep their
 * own cursors and use the single-pull query. */
export function pullBatchQuery(numbers: readonly number[]): string {
  const fields = pullFields?.trimEnd().slice(0, -1) ?? "";
  const pulls = numbers.map(
    (number, index) =>
      `pull${index}: pullRequest(number: ${number}) {${fields
        .replaceAll("$number", String(number))
        .replaceAll(/, after: \$(threads|history)/g, "")}`,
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
  const errors = answerErrors(page).flatMap(({ path, notFound }) => {
    const [root, field, ...rest] = path;
    if (root === "repository" && field === alias)
      return [
        {
          path: [root, "pullRequest", ...rest],
          type: notFound ? "NOT_FOUND" : null,
        },
      ];
    if (
      root === "repository" &&
      typeof field === "string" &&
      /^pull\d+$/.test(field)
    )
      return [];
    return [{ path, type: notFound ? "NOT_FOUND" : null }];
  });
  return {
    ...page,
    data: { repository: { ...repository, pullRequest: repository[alias] } },
    errors,
  };
}
