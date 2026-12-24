// Scope: the registry's commits and files, read ahead of the core, which
// asks for one at a time while one request each would not fit its deadline.
// Git names an object by its content, so what a commit holds never changes:
// it is kept, up to a bound, and reused by its OID. Where the branch points
// and what protects it can change, so neither is kept here.
import { CHECKPOINT_MOST_TEXT } from "../../core/source-bindings/checkpoint-files.ts";
import { RegistryOperationError } from "../../core/source-bindings/git-ref-store.ts";
import { isOid } from "../../core/source-bindings/reader.ts";
import {
  CHECKPOINT_PART_PREFIX,
  CHECKPOINT_PATH,
  ORG_DEFAULT_PATH,
} from "../../core/source-bindings/subjects.ts";
import { type Fields, fieldsOf } from "./answer-fields.ts";
import type { RegistryCalls } from "./github-calls.ts";
import {
  ABSENCE,
  BLOB,
  COMMIT_AT,
  COMMIT_COUNTS,
  COMMITS_PER_QUERY,
  type FilePart,
  filesDocument,
  HISTORY,
  subjectBlobsDocument,
} from "./github-documents.ts";
import { RegistryListings } from "./github-listings.ts";
import { Held } from "./held.ts";

/** How many commits, the one asked for included, one read of a file covers. */
const MOST_AHEAD = 400;
const MOST_COMMITS = 50_000;
/** Characters of paths and texts. */
const MOST_TEXT = 16_000_000;
/** Bound both the response size and concurrent requests for subject text. */
const SUBJECT_BLOBS_PER_QUERY = 50;
const SUBJECT_QUERIES_AT_ONCE = 8;
/** Characters of the contents read by their ID: the checkpoint's files. A
 * successor's verification reads its own checkpoint and the prior one, so
 * both fit whole, and neither pushes the other out on every pass. */
const MOST_CHECKPOINT_TEXT = 2 * CHECKPOINT_MOST_TEXT;

/** What each verification reads in every commit it walks, beside the subject's record. */
const ALWAYS_READ = [ORG_DEFAULT_PATH, CHECKPOINT_PATH];

/** A file's text, null when the commit has no such file, the ID of its content, or why none can be told. */
type FileRead =
  | { text: string | null }
  | { blob: string }
  | { problem: string };

/** One commit and the files to read in it. */
interface Wanted {
  oid: string;
  paths: string[];
}

/** A checkpoint states every subject and stays the same in each commit after it, so it is asked for by its content's ID and its text read once. */
const partOf = (path: string): FilePart =>
  path === CHECKPOINT_PATH || path.startsWith(CHECKPOINT_PART_PREFIX)
    ? "id"
    : "text";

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

function fileOf(value: unknown, part: FilePart): FileRead {
  if (value === null) return { text: null };
  const blob = fieldsOf(value);
  if (blob === null) return { problem: "is missing from the answer" };
  if (part === "id" && blob.__typename === "Blob")
    return isOid(blob.oid)
      ? { blob: blob.oid }
      : { problem: "has no content ID" };
  const problem = blobProblem(blob);
  return problem === null ? { text: blob.text as string } : { problem };
}

export class RegistryObjects {
  readonly #parents = new Held<string[] | null>(MOST_COMMITS, () => 1);
  readonly #files = new Held<string | null>(
    MOST_TEXT,
    (key, text) => key.length + (text?.length ?? 0),
  );
  /** The content each file holds that is read by its ID, and the text of each such content. */
  readonly #blobs = new Held<string>(MOST_COMMITS, () => 1);
  readonly #texts = new Held<string>(
    MOST_CHECKPOINT_TEXT,
    (_id, text) => text.length,
  );
  readonly #subjectTexts = new Held<string>(
    MOST_TEXT,
    (id, text) => id.length + text.length,
  );
  /** Each commit, with one proven to be before it on its chain. */
  readonly #descends = new Held<true>(MOST_COMMITS, () => 1);
  readonly #listings = new RegistryListings((oid) => this.#ahead(oid));
  /** The paths that are directories. */
  readonly #directories = new Held<true>(MOST_COMMITS, () => 1);
  /** The files GitHub gave nothing for that are proven to be no submodule, and whether no commit up to that one ever touched the path. */
  readonly #absent = new Held<{ untouched: boolean }>(MOST_COMMITS, () => 1);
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
    const [read] = await this.#readFiles(
      calls,
      oid,
      [path],
      [directoryOf(path) ?? path, ...ALWAYS_READ],
    );
    return this.#fileText(calls, oid, path, read);
  }

  /** All checkpoint paths share one paged read-ahead, then their blobs are read together. */
  async checkpointParts(
    calls: RegistryCalls,
    oid: string,
    paths: readonly string[],
  ): Promise<(string | null)[]> {
    const reads = await this.#readFiles(calls, oid, paths, []);
    const texts = await Promise.allSettled(
      paths.map((path, i) => this.#fileText(calls, oid, path, reads[i])),
    );
    return texts.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
  }

  /** Read each distinct subject blob once across a segment while it fits in the cache. */
  async subjectFiles(
    calls: RegistryCalls,
    oid: string,
    paths: readonly string[],
  ): Promise<(string | null)[]> {
    const ids = await this.#listings.subjectBlobs(calls, oid, paths);
    const texts = new Map<string, string>();
    const missing: string[] = [];
    for (const id of new Set(ids)) {
      if (id === null) continue;
      const cached = this.#subjectTexts.get(id);
      if (cached === undefined) missing.push(id);
      else texts.set(id, cached);
    }
    const perWave = SUBJECT_BLOBS_PER_QUERY * SUBJECT_QUERIES_AT_ONCE;
    for (let at = 0; at < missing.length; at += perWave) {
      const queries: Promise<void>[] = [];
      const end = Math.min(at + perWave, missing.length);
      for (let start = at; start < end; start += SUBJECT_BLOBS_PER_QUERY)
        queries.push(
          this.#readSubjectBlobs(
            calls,
            missing.slice(start, start + SUBJECT_BLOBS_PER_QUERY),
            texts,
          ),
        );
      for (const result of await Promise.allSettled(queries)) {
        if (result.status === "rejected") throw result.reason;
      }
    }
    return ids.map((id) => {
      if (id === null) return null;
      const text = texts.get(id);
      if (text === undefined)
        throw new RegistryOperationError(
          `the subject content ${id} was not read`,
        );
      return text;
    });
  }

  async #readSubjectBlobs(
    calls: RegistryCalls,
    ids: readonly string[],
    texts: Map<string, string>,
  ): Promise<void> {
    const answer = await calls.repository(
      subjectBlobsDocument(ids.length),
      Object.fromEntries(ids.map((id, i) => [`b${i}`, id])),
    );
    for (const [i, id] of ids.entries()) {
      const blob = fieldsOf(answer[`b${i}`]);
      if (blob?.oid !== id)
        throw new RegistryOperationError(
          `the subject content ${id} has no matching content ID`,
        );
      const problem = blobProblem(blob);
      if (problem !== null)
        throw new RegistryOperationError(
          `the subject content ${id} ${problem}`,
        );
      const text = blob.text as string;
      this.#subjectTexts.set(id, text);
      texts.set(id, text);
    }
  }

  async #fileText(
    calls: RegistryCalls,
    oid: string,
    path: string,
    read: FileRead | undefined,
  ): Promise<string | null> {
    if (read === undefined)
      throw new RegistryOperationError(`${path} in commit ${oid} was not read`);
    if ("problem" in read)
      throw new RegistryOperationError(
        `${path} in commit ${oid} ${read.problem}`,
      );
    if ("blob" in read) return this.#text(calls, read.blob);
    if (read.text !== null) return read.text;
    // The files read with this one are asked about next, so each that is
    // missing too is proven beside it. Only this one's answers count here.
    const beside = ALWAYS_READ.filter(
      (name) => name !== path && this.#files.get(fileKey(oid, name)) === null,
    ).map((name) => this.#proveAbsent(calls, oid, name));
    const directory = directoryOf(path);
    const [proven] = await Promise.allSettled([
      Promise.all([
        this.#proveAbsent(calls, oid, path),
        directory === null ? null : this.#proveDirectory(calls, oid, directory),
      ]),
      ...beside,
    ]);
    if (proven.status === "rejected") throw proven.reason;
    return null;
  }

  /** The files of commit `oid`, read with those of the commits after it. */
  files(calls: RegistryCalls, oid: string): Promise<string[]> {
    return this.#listings.files(calls, oid);
  }

  /**
   * Whether `newer` is `older` or has it on its first-parent chain, with no
   * merge between them that brings in a commit `older` does not have.
   *
   * The commits held are walked first. A longer way is proven by counting: a
   * chain of as many commits as `newer` has and `older` has not, from the one
   * to the other, leaves no room for a commit beside it. So the number of
   * requests is the same for any distance.
   */
  async descends(
    calls: RegistryCalls,
    older: string,
    newer: string,
  ): Promise<boolean> {
    const key = `${older} ${newer}`;
    if (this.#descends.get(key) === true) return true;
    await this.parents(calls, newer);
    const answer =
      this.#walkedTo(older, newer) ??
      (await this.#counted(calls, older, newer));
    if (answer) this.#descends.set(key, true);
    return answer;
  }

  /** The answer the commits held give, or null when they end before it. */
  #walkedTo(older: string, newer: string): boolean | null {
    let at: string | undefined = newer;
    while (at !== older) {
      const parents: string[] | null | undefined = this.#parents.get(at);
      if (parents === undefined) return null;
      if (parents?.length !== 1) return false;
      at = parents[0] as string;
    }
    return true;
  }

  async #counted(
    calls: RegistryCalls,
    older: string,
    newer: string,
  ): Promise<boolean> {
    const answer = await calls.repository(COMMIT_COUNTS, { older, newer });
    if (answer.older === null) return false;
    const [before, all] = [answer.older, answer.newer].map(
      (commit) => fieldsOf(fieldsOf(commit)?.history)?.totalCount,
    );
    if (typeof before !== "number" || typeof all !== "number")
      throw new RegistryOperationError(
        `GitHub did not count the commits up to ${older} and ${newer}`,
      );
    if (all <= before) return false;
    const { object } = await calls.repository(COMMIT_AT, {
      expression: `${newer}~${all - before}`,
    });
    return fieldsOf(object)?.oid === older;
  }

  /** What is held of the file, or undefined when it has not been read. */
  #held(oid: string, path: string): FileRead | undefined {
    const key = fileKey(oid, path);
    const blob = this.#blobs.get(key);
    if (blob !== undefined) return { blob };
    const text = this.#files.get(key);
    return text === undefined ? undefined : { text };
  }

  /** The text of the content `blob`. */
  async #text(calls: RegistryCalls, blob: string): Promise<string> {
    const held = this.#texts.get(blob);
    if (held !== undefined) return held;
    const { object } = await calls.repository(BLOB, { oid: blob });
    const read = fileOf(object ?? undefined, "text");
    if (!("text" in read) || read.text === null)
      throw new RegistryOperationError(
        `the content ${blob} ${"problem" in read ? read.problem : "is missing"}`,
      );
    this.#texts.set(blob, read.text);
    return read.text;
  }

  /** Proves that `directory` is one in commit `oid`, or absent there: no history of a path below it shows a submodule in its place. */
  async #proveDirectory(
    calls: RegistryCalls,
    oid: string,
    directory: string,
  ): Promise<void> {
    const key = fileKey(oid, directory);
    if (!this.#isHeld(oid, directory))
      await this.#readFiles(calls, oid, [directory], ALWAYS_READ);
    if (this.#directories.get(key) === true) return;
    if (this.#files.get(key) !== null)
      throw new RegistryOperationError(
        `${directory} in commit ${oid} is not a directory`,
      );
    await this.#proveAbsent(calls, oid, directory);
  }

  #isHeld(oid: string, path: string): boolean {
    return (
      this.#held(oid, path) !== undefined ||
      this.#directories.get(fileKey(oid, path)) !== undefined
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
    if (this.#absent.get(fileKey(oid, path)) !== undefined) return;
    const run: string[] = [];
    let at: string | undefined = oid;
    let untouched = false;
    while (
      !untouched &&
      at !== undefined &&
      this.#files.get(fileKey(at, path)) === null
    ) {
      run.push(at);
      untouched = this.#absent.get(fileKey(at, path))?.untouched === true;
      at = this.#next.get(at);
    }
    const last = run.at(-1) ?? oid;
    const proof = untouched
      ? { listed: null, touched: 0 }
      : await this.#absence(calls, last, path);
    if (proof.listed === null && proof.touched === 0) {
      for (const commit of run)
        this.#absent.set(fileKey(commit, path), { untouched: true });
      return;
    }
    const { listed } =
      last === oid ? proof : await this.#absence(calls, oid, path);
    if (listed !== null)
      throw new RegistryOperationError(
        `${listed} in commit ${oid} is an entry GitHub gives no content for, such as a submodule`,
      );
    this.#absent.set(fileKey(oid, path), { untouched: false });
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

  /** Commit `oid`, and those after it on the branch that one read covers. */
  #ahead(oid: string): string[] {
    const commits: string[] = [];
    let at: string | undefined = oid;
    while (at !== undefined && commits.length < MOST_AHEAD) {
      commits.push(at);
      at = this.#next.get(at);
    }
    return commits;
  }

  /** The files still to read from commit `oid` on, with requested paths first. */
  #wanted(
    oid: string,
    paths: readonly string[],
    beside: readonly string[],
  ): Wanted[] {
    const all = [...new Set([...paths, ...beside])];
    return this.#ahead(oid)
      .map((commit) => ({
        oid: commit,
        // The file asked for goes first, whatever is held of it.
        paths: all.filter(
          (name) =>
            (commit === oid && paths.includes(name)) ||
            !this.#isHeld(commit, name),
        ),
      }))
      .filter(({ paths }) => paths.length > 0);
  }

  /** Reads the requested paths in order. Only the page holding `oid` can fail the read. */
  async #readFiles(
    calls: RegistryCalls,
    oid: string,
    paths: readonly string[],
    beside: readonly string[],
  ): Promise<(FileRead | undefined)[]> {
    const cached = paths.map((path) => this.#held(oid, path));
    const missing = paths.filter((_, i) => cached[i] === undefined);
    if (missing.length === 0) return cached;
    const wanted = this.#wanted(oid, missing, beside);
    const queries: Promise<FileRead[]>[] = [];
    for (let at = 0; at < wanted.length; at += COMMITS_PER_QUERY)
      queries.push(
        this.#query(calls, wanted.slice(at, at + COMMITS_PER_QUERY)),
      );
    const [asked] = await Promise.allSettled(queries);
    if (asked?.status !== "fulfilled") throw asked?.reason;
    let at = 0;
    return cached.map((read) => read ?? asked.value[at++]);
  }

  /** Asks for the files of up to `COMMITS_PER_QUERY` commits and keeps what is certain; the first of them. */
  async #query(
    calls: RegistryCalls,
    wanted: readonly Wanted[],
  ): Promise<FileRead[]> {
    const files = wanted.flatMap(({ oid, paths }, commit) =>
      paths.map((path) => ({
        commit,
        key: fileKey(oid, path),
        part: partOf(path),
      })),
    );
    const answer = await calls.repository(
      filesDocument(
        wanted.length,
        files.map(({ part }) => part),
      ),
      Object.fromEntries([
        ...wanted.map(({ oid }, i) => [`c${i}`, oid]),
        ...files.map(({ key }, i) => [`f${i}`, key]),
      ]),
    );
    const known = wanted.map(({ oid }, i) => {
      const commit = fieldsOf(answer[`c${i}`]);
      return commit?.__typename === "Commit" && commit.oid === oid;
    });
    const reads = files.map(({ commit, key, part }, i): FileRead => {
      if (known[commit] !== true)
        return { problem: "is in no commit of the registry" };
      if (fieldsOf(answer[`f${i}`])?.__typename === "Tree")
        this.#directories.set(key, true);
      const read = fileOf(answer[`f${i}`], part);
      if ("text" in read) this.#files.set(key, read.text);
      if ("blob" in read) this.#blobs.set(key, read.blob);
      return read;
    });
    return reads.slice(0, wanted[0]?.paths.length);
  }
}
