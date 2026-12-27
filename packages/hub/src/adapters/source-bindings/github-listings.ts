// Scope: which files a commit of the GitHub registry holds, for a checkpoint
// to state: those at its root and in the record directories, read for many
// commits at once. What a commit lists never changes, so it is kept by the
// commit's ID. GitHub resolves every entry whose object a query asks for,
// which is slow, so each directory is named and only its entries are read.
import { byCodeUnit } from "../../core/source-bindings/checkpoint.ts";
import { isOid } from "../../core/source-bindings/reader.ts";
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

/** Regular file paths and their content IDs when the query asked for them. */
type ListedFiles = Map<string, unknown>;
type Listing = { files: ListedFiles } | { problem: string };

/** Adds what `directory` ("" for the root) lists to `files`; returns why a path of the registry's own is no regular file, or null. */
function listInto(
  files: ListedFiles,
  directory: string,
  entries: readonly unknown[],
): string | null {
  for (const value of entries) {
    const entry = fieldsOf(value);
    if (typeof entry?.name !== "string") return "lists an entry with no name";
    const path = directory === "" ? entry.name : `${directory}/${entry.name}`;
    if (entry.type === "blob" && entry.mode === REGULAR_FILE) {
      if (files.has(path)) return `lists ${path} more than once`;
      files.set(path, entry.oid);
    } else if (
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
  const files: ListedFiles = new Map();
  const problem = listInto(files, "", root);
  if (problem !== null) return { problem };
  for (const [at, name] of RECORD_DIRECTORIES.entries()) {
    if (files.has(name)) return { problem: `holds a file at ${name}` };
    if (!root.some((entry) => fieldsOf(entry)?.name === name)) continue;
    const entries = fieldsOf(answer[`d${i}_${at}`])?.entries;
    if (!Array.isArray(entries))
      return { problem: `did not list its directory ${name}` };
    const inside = listInto(files, name, entries);
    if (inside !== null) return { problem: inside };
  }
  return { files };
}

export class RegistryListings {
  readonly #files = new Held<ListedFiles>(
    MOST_PATHS,
    (_oid, files) => files.size + 1,
  );
  readonly #ahead: (oid: string) => string[];

  /** `ahead` names the commits to read with one: itself first, and those after it. */
  constructor(ahead: (oid: string) => string[]) {
    this.#ahead = ahead;
  }

  async files(calls: RegistryCalls, oid: string): Promise<string[]> {
    return [...(await this.#listing(calls, oid)).keys()].sort(byCodeUnit);
  }

  /** A complete regular-file listing proves both each subject's content ID and absence. */
  async subjectBlobs(
    calls: RegistryCalls,
    oid: string,
    paths: readonly string[],
  ): Promise<(string | null)[]> {
    const files = await this.#listing(calls, oid);
    return paths.map((path) => {
      if (!files.has(path)) return null;
      const blob = files.get(path);
      if (!isOid(blob))
        throw new RegistryOperationError(
          `${path} in commit ${oid} has no content ID`,
        );
      return blob;
    });
  }

  async #listing(calls: RegistryCalls, oid: string): Promise<ListedFiles> {
    const held = this.#files.get(oid);
    if (held !== undefined) return held;
    // Fetch one page at a time so read-ahead cannot evict the earlier pages
    // of a large registry before the caller can use them.
    const wanted = this.#ahead(oid)
      .slice(0, COMMITS_PER_QUERY)
      .filter((at) => this.#files.get(at) === undefined);
    const asked = await this.#query(calls, wanted);
    if ("problem" in asked)
      throw new RegistryOperationError(`commit ${oid} ${asked.problem}`);
    return asked.files;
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
    // Keep the requested listing newest, so a following subject read can
    // reuse it even when the others fill the cache.
    for (let i = listings.length - 1; i >= 0; i -= 1) {
      const listing = listings[i];
      if (listing !== undefined && "files" in listing)
        this.#files.set(commits[i] as string, listing.files);
    }
    return listings[0] ?? { problem: "was not read" };
  }
}
