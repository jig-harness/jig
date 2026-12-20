/**
 * The size of a pull request's diff and the files it changes, as the board's
 * one query reads them beside the facts of the Ready predicate
 * (`merge-facts.ts`). The predicate reads none of it: a file list longer than
 * one page leaves the pull request's readiness whole and only its files
 * unknown. The forge answers a diff it cannot compute with an error that fails
 * the whole query, so only a caller that shows the diff asks for it, never a
 * read that certifies or announces a merge.
 */
import { isRecord } from "../../../../../../plugin/shared/guards.ts";

/** The most files one read holds for a pull request. */
const FILES = 100;

/** The query's fields, which add one connection to each pull request. */
export const DIFF_FIELDS = `baseRefName additions deletions changedFiles
      files(first: ${FILES}) { totalCount pageInfo { hasNextPage } nodes { path additions deletions } }`;

/** One changed file and the lines added to and removed from it. */
export interface ChangedFile {
  path: string;
  lines: number;
}

export interface PullDiff {
  /** The branch it merges into. */
  branch: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  /** Every changed file; `null` when the read did not hold them all. */
  files: ChangedFile[] | null;
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function fileOf(node: unknown): ChangedFile | null {
  return isRecord(node) &&
    typeof node.path === "string" &&
    node.path !== "" &&
    count(node.additions) &&
    count(node.deletions)
    ? { path: node.path, lines: node.additions + node.deletions }
    : null;
}

/** The whole file list of a `files` connection; `null` when it continues, an entry does not read, or a path repeats. */
function filesOf(connection: unknown, expected: number): ChangedFile[] | null {
  if (
    !isRecord(connection) ||
    !Array.isArray(connection.nodes) ||
    !isRecord(connection.pageInfo) ||
    connection.pageInfo.hasNextPage !== false
  )
    return null;
  const files = connection.nodes
    .map(fileOf)
    .filter((file): file is ChangedFile => file !== null);
  const unique = new Set(files.map((file) => file.path));
  return files.length === connection.nodes.length &&
    files.length === expected &&
    unique.size === files.length
    ? files
    : null;
}

/** A pull request's diff from its part of the answer; absent when its counts did not read. */
export function diffOf(node: Record<string, unknown>): { diff?: PullDiff } {
  const { baseRefName, additions, deletions, changedFiles } = node;
  if (
    typeof baseRefName !== "string" ||
    !count(additions) ||
    !count(deletions) ||
    !count(changedFiles)
  )
    return {};
  return {
    diff: {
      branch: baseRefName,
      additions,
      deletions,
      changedFiles,
      files: filesOf(node.files, changedFiles),
    },
  };
}
