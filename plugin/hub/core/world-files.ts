/**
 * The files an open pull request changes, as the forge lists them at its
 * head (`GET /repos/{owner}/{repo}/pulls/{number}/files`, which the App's
 * Pull requests permission reads): a dispatcher's serialization places a
 * pull request in its change areas by them. A renamed file counts under
 * both its names, as the dispatcher's own listing counts it. The forge lists
 * at most `FILES_LISTED` files; a listing that reaches it is kept as not
 * complete, which no host reads as the pull request's files.
 */
import type { FactWrite } from "./world-operations.ts";

/** The fact a pull request's changed files are kept under: `{head, names, complete}`. */
export const FILES_FACT = "files";

/** The most files the forge lists for one pull request. */
const FILES_LISTED = 3000;

/** A file listing's row: its name, and its name before a rename. */
function rowNames(row: unknown): string[] | null {
  if (typeof row !== "object" || row === null) return null;
  const { filename, previous_filename: before } = row as Record<
    string,
    unknown
  >;
  if (typeof filename !== "string" || filename === "") return null;
  return typeof before === "string" && before !== ""
    ? [filename, before]
    : [filename];
}

/** The files fact one listing read at `head` gives; null when a row does not read. */
export function filesFact(
  rows: readonly unknown[],
  head: string,
  version: number,
): FactWrite | null {
  const names: string[] = [];
  for (const row of rows) {
    const named = rowNames(row);
    if (named === null) return null;
    names.push(...named);
  }
  return {
    fact: FILES_FACT,
    value: { head, names, complete: rows.length < FILES_LISTED },
    version,
  };
}
