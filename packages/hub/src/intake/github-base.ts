// Scope: validate the base branch and tip returned by GitHub.
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import type { ManagedBase } from "./github-reader.ts";
import { type ReadOutcome, unread } from "./read.ts";
import type { Json } from "./values.ts";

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
