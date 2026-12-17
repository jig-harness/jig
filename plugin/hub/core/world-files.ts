/**
 * The files an open pull request changes, as the forge lists them at its
 * head (`GET /repos/{owner}/{repo}/pulls/{number}/files`, which the App's
 * Pull requests permission reads): a dispatcher's serialization places a
 * pull request in its change areas by them. A renamed file counts under
 * both its names, as the dispatcher's own listing counts it. The listing is
 * a comparison with the base, so it is kept with the head, base branch and
 * base commit of the header it was read beside, and a host takes it only
 * while the copy still holds all of them. The forge lists at most
 * `FILES_LISTED` files; a listing that reaches it, or that could not be
 * read, is kept as not complete and without its names, which no host would
 * read: the rest of the pull request's read stands. The listing is read
 * after the pull request's header, page by page, so the header is read again
 * after the last page (`sameComparison`): a push, a base that moved or a
 * retarget in between leaves the listing unread, never kept beside a
 * comparison it was not wholly read at.
 */
import { isRecord } from "../../shared/guards.ts";
import type { JsonValue } from "./operations.ts";
import type { FactWrite, HeldTarget, TargetWrite } from "./world-operations.ts";

/** The fact a pull request's changed files are kept under: `{head, baseRef, baseHead, names, complete}`, with `unread` saying why a listing could not be read. */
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

/** The comparison a listing was read at, from the pull request's header. */
export type ListedAt = {
  readonly head: string;
  readonly baseRef: JsonValue;
  readonly baseHead: JsonValue;
};

/** The head, base branch and base commit a pull request document names. */
function comparisonOf(document: unknown): unknown[] {
  const at = (value: unknown, key: string): unknown =>
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)[key]
      : undefined;
  const base = at(document, "base");
  return [at(at(document, "head"), "sha"), at(base, "ref"), at(base, "sha")];
}

/** Whether two reads of a pull request name one head, base branch and base commit. */
export function sameComparison(before: unknown, after: unknown): boolean {
  const now = comparisonOf(after);
  return comparisonOf(before).every((value, index) => value === now[index]);
}

/** What `rows` list: every name, and whether they are all the files; why not, when they do not read. */
function listing(rows: readonly unknown[] | { readonly unread: string }): {
  names: string[];
  complete: boolean;
  unread?: string;
} {
  if ("unread" in rows)
    return { names: [], complete: false, unread: rows.unread };
  const names: string[] = [];
  for (const row of rows) {
    const named = rowNames(row);
    if (named === null)
      return {
        names: [],
        complete: false,
        unread: "a row of the listing does not read",
      };
    names.push(...named);
  }
  const complete = rows.length < FILES_LISTED;
  return { names: complete ? names : [], complete };
}

/** The files fact of one listing read at `at`: its `rows`, or why they were not read. */
export function filesFact(
  rows: readonly unknown[] | { readonly unread: string },
  at: ListedAt,
  version: number,
): FactWrite {
  return { fact: FILES_FACT, value: { ...at, ...listing(rows) }, version };
}

/** Whether a pull request header names a merged pull request. */
export function isMergedHeader(header: TargetWrite): boolean {
  return header.facts.some(
    (fact) => fact.fact === "merged" && fact.value === true,
  );
}

/**
 * The complete changed-files fact an already-merged pull request's copy holds
 * at `at`, carried forward at `version` so later reads of the immutable merge
 * skip `/pulls/{number}/files`; null when the copy was not already merged or
 * holds no complete listing at `at`.
 */
export function keptMergedFiles(
  held: HeldTarget | null | undefined,
  at: ListedAt,
  version: number,
): FactWrite | null {
  if (held?.facts.merged?.value !== true) return null;
  const value = held.facts[FILES_FACT]?.value;
  if (
    !isRecord(value) ||
    value.complete !== true ||
    value.head !== at.head ||
    value.baseRef !== at.baseRef ||
    value.baseHead !== at.baseHead ||
    !Array.isArray(value.names) ||
    !value.names.every((name) => typeof name === "string" && name !== "")
  )
    return null;
  return { fact: FILES_FACT, value, version };
}
