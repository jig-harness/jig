import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import type { MergeabilityAnswer } from "../storage/base-mergeability.ts";
import { visibleRepository } from "./github-base.ts";
import { mergeableStateOf } from "./github-facts.ts";
import type { GithubRepository } from "./github-reader-types.ts";
import {
  currentMergeComparison,
  MERGE_COMPARISON_FIELDS,
} from "./github-readiness.ts";
import { answerErrors } from "./graphql.ts";
import { type PageReader, unread } from "./read.ts";
import { commitSha, itemNumber, text } from "./values.ts";

export interface MergeabilityRequest {
  readonly repositoryId: string;
  readonly numbers: readonly number[];
}

export const MERGEABILITY_LIMIT = 200;
export const MERGEABILITY_OPERATION = "JigBaseMergeability";

export type InvalidMergeability = (
  repositoryId: string,
  number: number,
) => void;

type Batch = {
  readonly repository: GithubRepository;
  readonly numbers: readonly number[];
};

function answerOf(
  value: unknown,
  number: number,
): MergeabilityAnswer | undefined {
  const pull = object(value);
  if (!pull || pull.number !== number) return undefined;
  if (pull.state === "CLOSED" || pull.state === "MERGED") {
    const ref = text(pull.baseRefName, 255);
    if (
      pull.baseRefName !== undefined &&
      pull.baseRefName !== null &&
      ref === undefined
    )
      return undefined;
    return {
      number,
      ended: pull.state === "MERGED" ? "merged" : "closed",
      ...(ref ? { ref } : {}),
    };
  }
  const base = commitSha(object(object(pull.baseRef)?.target)?.oid);
  const head = commitSha(pull.headRefOid);
  const ref = text(pull.baseRefName, 255);
  if (!base || !head || !ref || pull.state !== "OPEN") return undefined;
  return {
    number,
    base,
    head,
    ref,
    state: currentMergeComparison(pull) ? mergeableStateOf(pull) : "unknown",
  };
}

export function readRepositoryMergeability(
  requests: readonly MergeabilityRequest[],
  repositories: ReadonlyMap<string, GithubRepository>,
  pages: (
    first: GithubRepository,
    others: readonly GithubRepository[],
  ) => PageReader,
  onInvalid?: InvalidMergeability,
) {
  const batches = requests.flatMap(({ repositoryId, numbers }) => {
    const repository = repositories.get(repositoryId);
    return repository ? [{ repository, numbers }] : [];
  });
  const first = batches[0]?.repository;
  return first && requests.length === batches.length
    ? readBaseMergeability(
        pages(
          first,
          batches.slice(1).map(({ repository }) => repository),
        ),
        batches,
        onInvalid,
      )
    : Promise.resolve(unread("outside-scope"));
}

async function readBaseMergeability(
  pages: PageReader,
  batches: readonly Batch[],
  onInvalid?: InvalidMergeability,
) {
  const first = batches[0];
  const count = batches.reduce(
    (total, { numbers }) => total + numbers.length,
    0,
  );
  if (
    !first ||
    count > MERGEABILITY_LIMIT ||
    batches.some(
      ({ repository, numbers }) =>
        repository.ownerId !== first.repository.ownerId ||
        numbers.some((number) => itemNumber(number) === undefined),
    )
  )
    return unread("outside-scope");
  const variables: Record<string, string> = { owner: first.repository.owner };
  const declarations = ["$owner: String!"];
  const repositories = batches.map(({ repository, numbers }, index) => {
    variables[`name${index}`] = repository.name;
    declarations.push(`$name${index}: String!`);
    const pulls = numbers.map(
      (number, slot) => `p${slot}: pullRequest(number: ${number}) {
      number state headRefOid baseRefName mergeable mergeStateStatus
      ${MERGE_COMPARISON_FIELDS}
      baseRef { target { oid } }
    }`,
    );
    return `r${index}: repository(owner: $owner, name: $name${index}) {
      databaseId owner { ... on User { databaseId } ... on Organization { databaseId } }
      ${pulls.join("\n")}
    }`;
  });
  const reply = await pages.page({
    operation: MERGEABILITY_OPERATION,
    query: `query ${MERGEABILITY_OPERATION}(${declarations.join(", ")}) {
      ${repositories.join("\n")}
      rateLimit { cost remaining resetAt }
    }`,
    variables,
  });
  if (!reply.ok) return reply;
  const data = object(reply.value.data);
  const errors = answerErrors(reply.value);
  return ok(
    batches.map(({ repository, numbers }, index) => {
      const key = `r${index}`;
      const found = visibleRepository(
        { data: { repository: data?.[key] } },
        repository,
      );
      return numbers.map((number, slot) => {
        const field = `p${slot}`;
        const failed = errors.some(
          ({ path }) =>
            path.length === 0 ||
            (path[0] === key && (path.length === 1 || path[1] === field)),
        );
        if (failed) return null;
        const answer = found ? answerOf(found[field], number) : undefined;
        if (answer === undefined) {
          onInvalid?.(repository.repositoryId, number);
          return null;
        }
        return answer;
      });
    }),
  );
}
