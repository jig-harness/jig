// Scope: the registry's commits and files, read ahead of the core, which
// asks for one at a time while one request each would not fit its deadline.
// Git names an object by its content, so what a commit holds never changes:
// it is kept, up to a bound, and reused by its OID. Where the branch points
// and what protects it can change, so neither is kept here.
import { RegistryOperationError } from "../../core/source-bindings/git-ref-store.ts";
import { isOid } from "../../core/source-bindings/reader.ts";
import { ORG_DEFAULT_PATH } from "../../core/source-bindings/subjects.ts";
import { type Fields, fieldsOf } from "./answer-fields.ts";
import type { RegistryCalls } from "./github-calls.ts";
import { ABSENCE, filesDocument, HISTORY } from "./github-documents.ts";

/** The commits whose files one query asks for. Asked for 100 at once, GitHub took 2 to 3 seconds; asked for 25, less than one, so queries of 25 run side by side. */
const COMMITS_PER_QUERY = 25;
/** How many commits, the one asked for included, one read of a file covers. */
const MOST_AHEAD = 400;
const MOST_COMMITS = 50_000;
/** Characters of paths and texts. */
const MOST_TEXT = 16_000_000;

/** A map that forgets its oldest entries once its values together weigh more than `limit`. */
class Held<T> {
  readonly #entries = new Map<string, T>();
  readonly #limit: number;
  readonly #weigh: (key: string, value: T) => number;
  #weight = 0;

  constructor(limit: number, weigh: (key: string, value: T) => number) {
    this.#limit = limit;
    this.#weigh = weigh;
  }

  get(key: string): T | undefined {
    return this.#entries.get(key);
  }

  set(key: string, value: T): void {
    this.#drop(key);
    this.#entries.set(key, value);
    this.#weight += this.#weigh(key, value);
    for (const oldest of this.#entries.keys()) {
      if (this.#weight <= this.#limit) return;
      this.#drop(oldest);
    }
  }

  #drop(key: string): void {
    const value = this.#entries.get(key);
    if (value === undefined) return;
    this.#entries.delete(key);
    this.#weight -= this.#weigh(key, value);
  }
}

/** A file's text, null when the commit has no such file, or why neither can be told. */
type FileRead = { text: string | null } | { problem: string };

/** One commit and the files to read in it. */
interface Wanted {
  oid: string;
  paths: string[];
}

const fileKey = (oid: string, path: string) => `${oid}:${path}`;

/** The directory `path` is in, or null for a path at the root. */
function directoryOf(path: string): string | null {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? null : path.slice(0, slash);
}

/** A commit of a history page, with its parents, or null for them when GitHub did not list them all. */
function commitOf(node: unknown): { oid: string; parents: string[] | null } {
  const commit = fieldsOf(node);
  const parents = fieldsOf(commit?.parents);
  const nodes = parents?.nodes;
  const oids = Array.isArray(nodes)
    ? nodes.map((parent) => fieldsOf(parent)?.oid)
    : [null];
  if (!isOid(commit?.oid) || !oids.every(isOid))
    throw new RegistryOperationError("a page of the history is malformed");
  return {
    oid: commit.oid,
    parents: parents?.totalCount === oids.length ? oids : null,
  };
}

/** Why GitHub's answer for a file is not its exact text, or null when it is. */
function blobProblem(blob: Fields): string | null {
  if (blob.__typename !== "Blob")
    return `is a ${String(blob.__typename)}, not a file`;
  if (blob.isBinary !== false) return "is not text";
  if (blob.isTruncated !== false) return "is too long for GitHub to give whole";
  return typeof blob.text === "string" &&
    new TextEncoder().encode(blob.text).length === blob.byteSize
    ? null
    : "did not arrive as the bytes it has";
}

/** The names a directory of an answer lists, or null when there is no such directory. An entry without one could be the file looked for, so it fails the read. */
function namesIn(directory: unknown): string[] | null {
  const entries = fieldsOf(directory)?.entries;
  if (!Array.isArray(entries)) return null;
  return entries.map((entry) => {
    const name = fieldsOf(entry)?.name;
    if (typeof name !== "string" || name === "")
      throw new RegistryOperationError("a directory lists an entry of no name");
    return name;
  });
}

function fileOf(value: unknown): FileRead {
  if (value === null) return { text: null };
  const blob = fieldsOf(value);
  if (blob === null) return { problem: "is missing from the answer" };
  const problem = blobProblem(blob);
  return problem === null ? { text: blob.text as string } : { problem };
}

export class RegistryObjects {
  readonly #parents = new Held<string[] | null>(MOST_COMMITS, () => 1);
  readonly #files = new Held<string | null>(
    MOST_TEXT,
    (key, text) => key.length + (text?.length ?? 0),
  );
  /** The paths that are directories. */
  readonly #directories = new Held<true>(MOST_COMMITS, () => 1);
  /** The files GitHub gave nothing for that are proven to be no submodule. */
  readonly #absent = new Held<true>(MOST_COMMITS, () => 1);
  /** For each commit walked to, the one the walk came from: the next on the branch. */
  readonly #next = new Held<string>(MOST_COMMITS, () => 1);

  /** The parents of commit `oid`, read with the commits before it. */
  async parents(calls: RegistryCalls, oid: string): Promise<string[]> {
    if (this.#parents.get(oid) === undefined)
      await this.#readHistory(calls, oid);
    const parents = this.#parents.get(oid);
    if (parents === undefined)
      throw new RegistryOperationError(
        `the history GitHub gave for commit ${oid} does not hold it`,
      );
    if (parents === null)
      throw new RegistryOperationError(
        `commit ${oid} has parents GitHub did not list`,
      );
    const [first] = parents;
    if (first !== undefined) this.#next.set(first, oid);
    return [...parents];
  }

  /** The file's text in commit `oid`, null when it is confirmed absent there, read with the commits after it. */
  async file(
    calls: RegistryCalls,
    oid: string,
    path: string,
  ): Promise<string | null> {
    const held = this.#files.get(fileKey(oid, path));
    const read =
      held === undefined
        ? await this.#readFiles(calls, oid, path)
        : { text: held };
    if ("problem" in read)
      throw new RegistryOperationError(
        `${path} in commit ${oid} ${read.problem}`,
      );
    if (read.text !== null) return read.text;
    const directory = directoryOf(path);
    await Promise.all([
      this.#proveAbsent(calls, oid, path),
      directory === null ? null : this.#proveDirectory(calls, oid, directory),
    ]);
    return null;
  }

  /** Proves that `directory` is one in commit `oid`, or absent there: no history of a path below it shows a submodule in its place. */
  async #proveDirectory(
    calls: RegistryCalls,
    oid: string,
    directory: string,
  ): Promise<void> {
    const key = fileKey(oid, directory);
    if (!this.#isHeld(key)) await this.#readFiles(calls, oid, directory);
    if (this.#directories.get(key) === true) return;
    if (this.#files.get(key) !== null)
      throw new RegistryOperationError(
        `${directory} in commit ${oid} is not a directory`,
      );
    await this.#proveAbsent(calls, oid, directory);
  }

  #isHeld(key: string): boolean {
    return (
      this.#files.get(key) !== undefined ||
      this.#directories.get(key) !== undefined
    );
  }

  /**
   * Proves that `path`, which GitHub gave nothing for in commit `oid`, is
   * absent there. The last of the commits after it that lack the file too is
   * asked first: where no commit up to that one ever touched the path, one
   * answer proves them all.
   */
  async #proveAbsent(
    calls: RegistryCalls,
    oid: string,
    path: string,
  ): Promise<void> {
    if (this.#absent.get(fileKey(oid, path)) === true) return;
    const run: string[] = [];
    let at: string | undefined = oid;
    while (at !== undefined && this.#files.get(fileKey(at, path)) === null) {
      run.push(at);
      at = this.#next.get(at);
    }
    const last = run.at(-1) ?? oid;
    const proof = await this.#absence(calls, last, path);
    if (proof.listed === null && proof.touched === 0) {
      for (const commit of run) this.#absent.set(fileKey(commit, path), true);
      return;
    }
    const { listed } =
      last === oid ? proof : await this.#absence(calls, oid, path);
    if (listed !== null)
      throw new RegistryOperationError(
        `${listed} in commit ${oid} is an entry GitHub gives no content for, such as a submodule`,
      );
    this.#absent.set(fileKey(oid, path), true);
  }

  /** What commit `oid` lists at `path`, or above it where its directory should be (null: nothing), and how many commits up to it touched `path`. */
  async #absence(
    calls: RegistryCalls,
    oid: string,
    path: string,
  ): Promise<{ listed: string | null; touched: number }> {
    const directory = directoryOf(path);
    const answer = await calls.repository(ABSENCE, {
      oid,
      path,
      directory: fileKey(oid, directory ?? path),
    });
    const commit = fieldsOf(answer.object);
    const root = namesIn(commit?.tree);
    const touched = fieldsOf(commit?.history)?.totalCount;
    if (root === null || typeof touched !== "number")
      throw new RegistryOperationError(
        `GitHub did not say what commit ${oid} holds at ${path}`,
      );
    if (!root.includes(directory ?? path)) return { listed: null, touched };
    if (directory === null) return { listed: path, touched };
    const names = namesIn(answer.directory);
    if (names === null) return { listed: directory, touched };
    return {
      listed: names.includes(path.slice(directory.length + 1)) ? path : null,
      touched,
    };
  }

  async #readHistory(calls: RegistryCalls, oid: string): Promise<void> {
    const { object } = await calls.repository(HISTORY, { oid });
    const nodes = fieldsOf(fieldsOf(object)?.history)?.nodes;
    if (!Array.isArray(nodes))
      throw new RegistryOperationError(
        `the registry has no commit ${oid} to read a history from`,
      );
    for (const commit of nodes.map(commitOf))
      this.#parents.set(commit.oid, commit.parents);
  }

  /** The files still to read from commit `oid` on, `oid`'s first: `path`, the directory it is in, and the declaration each verification reads too. */
  #wanted(oid: string, path: string): Wanted[] {
    const wanted: Wanted[] = [];
    const all = [
      ...new Set([path, directoryOf(path) ?? path, ORG_DEFAULT_PATH]),
    ];
    let at: string | undefined = oid;
    for (let count = 0; at !== undefined && count < MOST_AHEAD; count += 1) {
      const commit: string = at;
      // The file asked for goes first, whatever is held of it.
      const paths = all.filter(
        (name) =>
          (name === path && commit === oid) ||
          !this.#isHeld(fileKey(commit, name)),
      );
      if (paths.length > 0) wanted.push({ oid: commit, paths });
      at = this.#next.get(commit);
    }
    return wanted;
  }

  /** Reads `path` in commit `oid`, and ahead of it. Only the query that holds that commit can fail the read. */
  async #readFiles(
    calls: RegistryCalls,
    oid: string,
    path: string,
  ): Promise<FileRead> {
    const wanted = this.#wanted(oid, path);
    const queries: Promise<FileRead>[] = [];
    for (let at = 0; at < wanted.length; at += COMMITS_PER_QUERY)
      queries.push(
        this.#query(calls, wanted.slice(at, at + COMMITS_PER_QUERY)),
      );
    const [asked] = await Promise.allSettled(queries);
    if (asked?.status === "fulfilled") return asked.value;
    throw asked?.reason;
  }

  /** Asks for the files of up to `COMMITS_PER_QUERY` commits and keeps what is certain; the first of them. */
  async #query(
    calls: RegistryCalls,
    wanted: readonly Wanted[],
  ): Promise<FileRead> {
    const files = wanted.flatMap(({ oid, paths }, commit) =>
      paths.map((path) => ({ commit, key: fileKey(oid, path) })),
    );
    const answer = await calls.repository(
      filesDocument(wanted.length, files.length),
      Object.fromEntries([
        ...wanted.map(({ oid }, i) => [`c${i}`, oid]),
        ...files.map(({ key }, i) => [`f${i}`, key]),
      ]),
    );
    const known = wanted.map(({ oid }, i) => {
      const commit = fieldsOf(answer[`c${i}`]);
      return commit?.__typename === "Commit" && commit.oid === oid;
    });
    const reads = files.map(({ commit, key }, i): FileRead => {
      if (known[commit] !== true)
        return { problem: "is in no commit of the registry" };
      if (fieldsOf(answer[`f${i}`])?.__typename === "Tree")
        this.#directories.set(key, true);
      const read = fileOf(answer[`f${i}`]);
      if ("text" in read) this.#files.set(key, read.text);
      return read;
    });
    return reads[0] ?? { problem: "was not read" };
  }
}
