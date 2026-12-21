// Scope: validate the base branch, tip and hold-label policy returned by GitHub.
import {
  DEFAULT_HOLD_LABELS,
  parseHoldLabels,
} from "@jig/protocol/hold-labels";
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import type { ManagedBase } from "./github-reader.ts";
import { priorityPolicyError } from "./github-priority.ts";
import { type answerErrors, missing } from "./graphql.ts";
import { type ReadOutcome, unread } from "./read.ts";
import type { Json } from "./values.ts";

/** Where an issue/base answer holds the `.config/jig.yaml` blob. */
export const ISSUE_POLICY_PATH = ["repository", "priorityPolicy"];

const SHA = /^[a-f0-9]{40}$/;

/** An integration branch cannot be a branch the publisher may write. */
export function baseProblem(branch: string): string | undefined {
  if (
    !branch ||
    branch.length > 255 ||
    branch.startsWith("-") ||
    branch === "HEAD" ||
    branch.includes("..") ||
    branch.includes("@{") ||
    /[\s~^:?*[\\\p{Cc}]/u.test(branch) ||
    branch.endsWith(".") ||
    branch
      .split("/")
      .some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
  )
    return "The managed base has an invalid branch name.";
  if (branch === "jig" || branch.startsWith("jig/issue-"))
    return "The managed base is reserved for managed work.";
  return undefined;
}

/** Hold labels parsed from a GraphQL `.config/jig.yaml` blob. Missing file
 * uses `DEFAULT_HOLD_LABELS`; truncated or malformed YAML returns `null` so
 * callers fail closed until a valid policy is read. */
function policyHoldLabels(value: unknown): readonly string[] | null {
  if (value === null || value === undefined) return DEFAULT_HOLD_LABELS;
  const blob = object(value);
  if (blob?.isTruncated !== false || typeof blob.text !== "string") return null;
  return parseHoldLabels(blob.text) ?? null;
}

/** Hold labels from a GraphQL `repository` answer, allowing a NOT_FOUND error
 * when `.config/jig.yaml` does not exist on the branch. Returns `null` when the
 * policy blob is invalid, truncated, or unreadable, and `undefined` when not queried. */
export function locateHoldLabels(
  enclosing: Json,
  errors: readonly ReturnType<typeof answerErrors>[number][],
  enabled = true,
): readonly string[] | null | undefined {
  if (!enabled) return undefined;
  const policyErrors = errors.filter(priorityPolicyError);
  if (policyErrors.length > 0)
    return policyErrors.every((error) => missing(error, ISSUE_POLICY_PATH))
      ? policyHoldLabels(null)
      : null;
  return policyHoldLabels(enclosing.priorityPolicy);
}

export function baseAt(
  found: Json,
  configured: string | undefined,
): ReadOutcome<ManagedBase> {
  const defaultRef = object(found.defaultBranchRef);
  const branch = configured ?? defaultRef?.name;
  if (typeof branch !== "string") return unread("invalid-reply");
  const problem = baseProblem(branch);
  if (problem) return unread("invalid-reply", null, problem);
  if (configured !== undefined && found.ref === null)
    return unread(
      "not-visible",
      null,
      `The managed base branch ${branch.length > 120 ? `${branch.slice(0, 120)}…` : branch} does not exist.`,
    );
  const ref = configured === undefined ? defaultRef : object(found.ref);
  const sha = object(ref?.target)?.oid;
  return typeof sha === "string" && SHA.test(sha)
    ? ok({ baseBranch: branch, baseSha: sha })
    : unread("invalid-reply");
}
