// Scope: finding the one item a GitHub answer holds, bound to the expected
// repository, with its policy, priority and hold labels.
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import type { TrustedReadCommit } from "../storage/index.ts";
import {
  issuePolicyBlob,
  locateHoldLabels,
  managedBaseOf,
  visibleRepository,
} from "./github-base.ts";
import { issuePriorityError, readIssuePriority } from "./github-priority.ts";
import type { GithubRepository } from "./github-reader-types.ts";
import { answerErrors, below, missing, withoutFailed } from "./graphql.ts";
import {
  type ReadOutcome,
  type SourcePage,
  type TargetAnswer,
  unread,
} from "./read.ts";
import type { Json } from "./values.ts";

export type Found = {
  readonly kind: "item";
  readonly item: Json;
  readonly repo: string;
  readonly partial: boolean;
  readonly managedBase: string | undefined;
  readonly policy: unknown;
  readonly priority: number | null | undefined;
  readonly priorityGap: TrustedReadCommit["priorityGap"] | undefined;
  readonly holdLabels: readonly string[] | null | undefined;
};
export type Located =
  | Found
  | Extract<TargetAnswer, { readonly kind: "absent" }>;

/** Where an answer holds one item, and the ID it must carry there. */
export interface Sought {
  readonly field: "pullRequest" | "issue" | "object";
  readonly id: "number" | "oid";
  readonly value: string | number;
}

function policyOf(
  field: Sought["field"],
  item: Json,
  repository: Json,
  errors: ReturnType<typeof answerErrors>,
) {
  if (field === "issue") return issuePolicyBlob(repository, errors);
  const policyFile = object(object(item.baseRef)?.target)?.file;
  return policyFile === null ? null : object(policyFile)?.object;
}

/** Where a pull's answer holds the policy file of its base commit. */
const POLICY_FILE = ["repository", "pullRequest", "baseRef", "target", "file"];

/**
 * Find one item. Only an answer that shows the expected repository and says
 * that the item does not exist makes it absent. Any other error on the way to
 * the item, or a silent null, leaves the question open.
 */
export function locate(
  answer: SourcePage,
  repository: GithubRepository,
  { field, id, value }: Sought,
): ReadOutcome<Located> {
  const enclosing = visibleRepository(answer, repository);
  if (!enclosing) return unread("not-visible");
  // GitHub reports a file that the commit does not hold as an error. That is a
  // whole answer: the base has no policy of its own.
  const allErrors = answerErrors(answer);
  const optional =
    field === "issue" ? allErrors.filter(issuePriorityError) : [];
  const errors = allErrors.filter(
    (error) => !missing(error, POLICY_FILE) && !optional.includes(error),
  );
  const path = ["repository", field];
  const found = object(enclosing[field]);
  if (found) {
    const repo = String(enclosing.nameWithOwner).toLowerCase();
    const item = withoutFailed(found, errors, path);
    return item[id] === value && errors.every((error) => below(error, path))
      ? ok({
          kind: "item",
          item,
          repo,
          partial: errors.length > 0,
          managedBase: managedBaseOf(repository, enclosing),
          ...(field === "issue"
            ? readIssuePriority(enclosing, item, optional)
            : { priority: undefined, priorityGap: undefined }),
          holdLabels: locateHoldLabels(enclosing, optional, field === "issue"),
          policy: policyOf(field, item, enclosing, optional),
        })
      : unread("invalid-reply");
  }
  if (enclosing[field] !== null) return unread("invalid-reply");
  const { authorityGeneration } = answer;
  return errors.length > 0 && errors.every((error) => missing(error, path))
    ? ok({ kind: "absent", authorityGeneration })
    : unread("not-visible");
}
