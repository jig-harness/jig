// Scope: which files a commit of the GitHub registry holds, for a checkpoint
// to state: those at its root and in the record directories, read for many
// commits at once. What a commit lists never changes, so it is kept by the
// commit's ID. GitHub resolves every entry whose object a query asks for,
// which is slow, so each directory is named and only its entries are read.
import { RegistryOperationError } from "../../core/source-bindings/git-ref-store.ts";
import {
  isRegistryPath,
  RECORD_DIRECTORIES,
} from "../../core/source-bindings/subjects.ts";
import { type Fields, fieldsOf } from "./answer-fields.ts";
import type { RegistryCalls } from "./github-calls.ts";
import { COMMITS_PER_QUERY, listingsDocument } from "./github-documents.ts";
import { Held } from "./held.ts";

/** How many paths all the listings held may name. */
const MOST_PATHS = 500_000;

const REGULAR_FILE = 0o100644;

type Listing = { files: string[] } | { problem: string };

/** Adds what `directory` ("" for the root) lists to `files`; returns why a path of the registry's own is no regular file, or null. */
function listInto(
  files: string[],
  directory: string,
  entries: readonly unknown[],
): string | null {
  for (const value of entries) {
    const entry = fieldsOf(value);
    if (typeof entry?.name !== "string") return "lists an entry with no name";
    const path = directory === "" ? entry.name : `${directory}/${entry.name}`;
    if (entry.type === "blob" && entry.mode === REGULAR_FILE) files.push(path);
    else if (
      isRegistryPath(path) &&
      !(
        entry.type === "tree" &&
        RECORD_DIRECTORIES.some((name) => name === path)
      )
    )
      return `holds ${path}, which is not a regular file`;
  }
  return null;
}

/** The `i`th commit's files in GitHub's answer, or why they cannot be told. */
function listingOf(answer: Fields, oid: string, i: number): Listing {
  const commit = fieldsOf(answer[`c${i}`]);
  const root = fieldsOf(commit?.tree)?.entries;
  if (commit?.oid !== oid || !Array.isArray(root))
    return { problem: "is no commit of the registry" };
  const files: string[] = [];
  const problem = listInto(files, "", root);
  if (problem !== null) return { problem };
  for (const [at, name] of RECORD_DIRECTORIES.entries()) {
    if (files.includes(name)) return { problem: `holds a file at ${name}` };
    if (!root.some((entry) => fieldsOf(entry)?.name === name)) continue;
    const entries = fieldsOf(answer[`d${i}_${at}`])?.entries;
    if (!Array.isArray(entries))
      return { problem: `did not list its directory ${name}` };
    const inside = listInto(files, name, entries);
    if (inside !== null) return { problem: inside };
  }
  return { files: files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
}

export class RegistryListings {
  readonly #files = new Held<string[]>(
    MOST_PATHS,
    (_oid, files) => files.length + 1,
  );
  readonly #ahead: (oid: string) => string[];

  /** `ahead` names the commits to read with one: itself first, and those after it. */
  constructor(ahead: (oid: string) => string[]) {
    this.#ahead = ahead;
  }

  async files(calls: RegistryCalls, oid: string): Promise<string[]> {
    const held = this.#files.get(oid);
    if (held !== undefined) return [...held];
    const wanted = this.#ahead(oid).filter(
      (at) => this.#files.get(at) === undefined,
    );
    const queries: Promise<Listing>[] = [];
    for (let at = 0; at < wanted.length; at += COMMITS_PER_QUERY)
      queries.push(
        this.#query(calls, wanted.slice(at, at + COMMITS_PER_QUERY)),
      );
    // Only the query that holds the commit asked for can fail the read.
    const [asked] = await Promise.allSettled(queries);
    if (asked?.status !== "fulfilled") throw asked?.reason;
    if ("problem" in asked.value)
      throw new RegistryOperationError(`commit ${oid} ${asked.value.problem}`);
    return [...asked.value.files];
  }

  /** Lists up to `COMMITS_PER_QUERY` commits and keeps what is certain; the first of them. */
  async #query(
    calls: RegistryCalls,
    commits: readonly string[],
  ): Promise<Listing> {
    const answer = await calls.repository(
      listingsDocument(commits.length, RECORD_DIRECTORIES),
      Object.fromEntries(
        commits.flatMap((oid, i) => [
          [`c${i}`, oid],
          ...RECORD_DIRECTORIES.map((name, at) => [
            `d${i}_${at}`,
            `${oid}:${name}`,
          ]),
        ]),
      ),
    );
    const listings = commits.map((oid, i) => listingOf(answer, oid, i));
    for (const [i, listing] of listings.entries())
      if ("files" in listing)
        this.#files.set(commits[i] as string, listing.files);
    return listings[0] ?? { problem: "was not read" };
  }
}
