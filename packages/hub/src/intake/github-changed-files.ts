// The comparison is addressed by two immutable commits. The response is
// useful only beside the pull and repository verification that enclosed it.
import type { PullReadinessFacts } from "../core/pull-readiness.ts";
import { object } from "../server/wire.ts";
import { commitSha } from "./values.ts";

export const COMPARE_OPERATION = "JigCompareFiles";
const FILE_LIMIT = 300;

export interface Comparison {
  readonly headSha: string;
  readonly baseSha: string;
}

function pathOf(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    value.isWellFormed() &&
    !value.includes("\0") &&
    value
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
    ? value
    : undefined;
}

function comparedFile(value: unknown) {
  const file = object(value);
  const path = pathOf(file?.filename);
  if (
    !file ||
    !path ||
    !Number.isSafeInteger(file.additions) ||
    !Number.isSafeInteger(file.deletions) ||
    Number(file.additions) < 0 ||
    Number(file.deletions) < 0
  )
    return undefined;
  const prior = pathOf(file.previous_filename);
  if (file.status === "renamed" || file.status === "copied") {
    if (!prior || prior === path) return undefined;
  } else if (
    file.previous_filename !== undefined ||
    !["added", "removed", "modified", "changed", "unchanged"].includes(
      String(file.status),
    )
  ) {
    return undefined;
  }
  return {
    path,
    ...(prior ? { previousPath: prior } : {}),
    additions: Number(file.additions),
    deletions: Number(file.deletions),
  };
}

export function changedFiles(
  answer: unknown,
  comparison: Comparison,
): NonNullable<PullReadinessFacts["changedFiles"]> | null {
  const body = object(answer);
  const { baseSha, headSha } = comparison;
  if (
    commitSha(object(body?.base_commit)?.sha) !== baseSha ||
    !commitSha(object(body?.merge_base_commit)?.sha) ||
    !Array.isArray(body?.files) ||
    body.files.length >= FILE_LIMIT
  )
    return null;
  const files = body.files.map(comparedFile);
  if (files.some((file) => file === undefined)) return null;
  const complete = files.filter((file) => file !== undefined);
  if (new Set(complete.map(({ path }) => path)).size !== complete.length)
    return null;
  return {
    baseSha,
    headSha,
    files: complete,
    paths: [
      ...new Set(
        complete.flatMap(({ path, previousPath }) =>
          previousPath ? [path, previousPath] : [path],
        ),
      ),
    ],
  };
}
