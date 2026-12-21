/**
 * Reads one historical change: two commits of a repository, named by their
 * full identifiers, and nothing else of it.
 *
 * Every git command runs in an empty temporary repository that only borrows
 * the source's objects, with an environment holding just what is named here.
 * So the source's configuration, attributes, grafts, shallow boundary,
 * replacement objects, refs, index and working tree are never read, and
 * nothing can be fetched. An identifier is the hash of what it names, so the
 * same two commits give the same answers whatever the repository became since.
 * The object store itself is trusted to hold that: git does not hash an object
 * again when it reads one, so whoever can write to the store could put other
 * content under an identifier unnoticed.
 *
 * A caller names a commit as `base` or `head` and has no way to name another:
 * a later fix in the same object store is out of its reach.
 */
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { registerCleanup } from "../../plugin/shared/cleanup.ts";
import {
  attempt,
  Defect,
  type Failure,
  failed,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { type Bounded, runBounded } from "./bounded-child.ts";

/** One path a change touched. A rename keeps both names. */
export interface ChangedPath {
  status: "added" | "deleted" | "modified" | "renamed" | "type-changed";
  path: string;
  /** The name before a rename; absent otherwise. */
  from?: string;
}

/** One name in a commit's tree, and what stands there. */
export interface ListedFile {
  path: string;
  kind: "file" | "link" | "submodule";
}

/** One path's whole content, or why a read of many has none of it. */
export type FileContent = Outcome<
  Uint8Array,
  "not-found" | "unreadable" | "too-large"
>;

/** The most bytes a read of many files takes: for one file, and for all of them. */
export interface MostBytes {
  each: number;
  together: number;
}

export interface History {
  readonly base: string;
  readonly head: string;
  /** The identifiers of the two commits' trees: two commits with one tree hold the same files. */
  readonly trees: { readonly base: string; readonly head: string };
  /** The version of the git that answers, such as `2.53.0`. */
  readonly gitVersion: string;
  /** Every path that differs between the two commits, in the order of their names' bytes. */
  changedPaths(): Promise<Outcome<ChangedPath[], "unreadable">>;
  /**
   * Every name the commit's tree holds, in the order of their bytes. With one
   * that is not valid UTF-8, or more than are kept, there is no list: one
   * that lacks a name reads like a whole one.
   */
  listFiles(
    revision: "base" | "head",
  ): Promise<Outcome<ListedFile[], "unreadable">>;
  /**
   * The first `maxBytes` of the regular file at `path`, a repository-relative
   * name taken as it is written. A link, a directory or a submodule there is
   * `unreadable`, since the path does exist, and so is a path inside a
   * submodule, whose files this repository does not hold.
   */
  readFile(
    revision: "base" | "head",
    path: string,
    maxBytes: number,
  ): Promise<
    Outcome<
      { bytes: Uint8Array; truncated: boolean },
      "unreadable" | "not-found"
    >
  >;
  /**
   * The whole content of each of `paths`, read through targeted lookups and
   * one command for their contents. Every path has an answer: a file over
   * `most.each` bytes is `too-large`, and the rest is as `readFile` has it.
   * Nothing is read when they are over `most.together`.
   */
  readFiles(
    revision: "base" | "head",
    paths: readonly string[],
    most: MostBytes,
  ): Promise<Outcome<ReadonlyMap<string, FileContent>, "unreadable">>;
  /**
   * The first time git itself failed an answer (past its deadline, with an
   * error, for want of an object); null while it has not. That says nothing
   * of the two commits, and a reader may have taken it for a gap of theirs,
   * so no evidence read from this history may be kept then.
   */
  gitFailure(): Failure<"unreadable"> | null;
  /** Remove the temporary repository. Nothing can be read afterwards. */
  close(): void;
}

/** The deadline of one git command. */
const DEADLINE_MS = 60_000;
/** The most bytes kept of one git command's output, a file's content included. */
const MOST_BYTES = 16 * 1024 * 1024;
/** The first git with `GIT_NO_LAZY_FETCH`, without which a partial clone would fetch a missing object. */
const OLDEST_GIT = [2, 45] as const;

/**
 * Rename detection as every comparison uses it: names pair at half their
 * content alike, however many files changed (`-l0`), and an empty file, which
 * is like every other empty file, pairs with none.
 */
const COMPARE = [
  "diff-tree",
  "-r",
  "-z",
  "--name-status",
  "--find-renames=50%",
  "-l0",
  "--no-rename-empty",
];

/** A commit's whole identifier, as git writes it. */
export const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A git command's output, or why there is none. */
export type Git = (
  args: string[],
  options?: { input?: string; mostBytes?: number },
) => Promise<Outcome<Bounded, "child-failed">>;

/** A commit as its raw object states it. */
interface Commit {
  tree: string;
  firstParent: string | null;
}

/** The git directory `path` is, or the one a `.git` file there points to. */
function gitDirectory(path: string): string {
  if (!statSync(path).isFile()) return path;
  const pointer = /^gitdir: (.+)$/m.exec(readFileSync(path, "utf8"))?.[1];
  return pointer === undefined ? path : resolve(dirname(path), pointer);
}

/** Where the repository of `gitDir` keeps its objects. A linked worktree names the repository it shares them with in `commondir`. */
export function objectsDirectory(
  gitDir: string,
): Outcome<string, "no-objects"> {
  return attempt("no-objects", "its object store", () => {
    const own = gitDirectory(resolve(gitDir));
    const shared = join(own, "commondir");
    const common = statSync(shared, { throwIfNoEntry: false })?.isFile()
      ? resolve(own, readFileSync(shared, "utf8").trim())
      : own;
    const objects = join(common, "objects");
    readdirSync(objects);
    return objects;
  });
}

/** The whole environment of a git command that borrows `objects`. */
export function gitEnvironment(objects: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    // Quoted, since a bare entry ends at a colon and a leading `#` comments it out.
    GIT_ALTERNATE_OBJECT_DIRECTORIES: `"${objects.replace(/["\\]/g, "\\$&")}"`,
  };
}

/** The version git states, or null when it is too old or is not stated. */
export function usableVersion(stated: string): string | null {
  const found = /^git version ((\d+)\.(\d+)\S*)/.exec(stated);
  if (found === null) return null;
  const [major, minor] = [Number(found[2]), Number(found[3])];
  const [oldMajor, oldMinor] = OLDEST_GIT;
  const recent = major > oldMajor || (major === oldMajor && minor >= oldMinor);
  return recent ? (found[1] ?? null) : null;
}

/** Bytes as text, or null when they are not valid UTF-8. */
function exactText(bytes: Uint8Array): string | null {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const read = attempt("not-utf-8", "", () => decoder.decode(bytes));
  return read.ok ? read.value : null;
}

const STATUS: Record<string, ChangedPath["status"] | undefined> = {
  A: "added",
  D: "deleted",
  M: "modified",
  T: "type-changed",
};

/** The next change `fields` holds, its last field being the first one written; null for a status this comparison never asks for. */
function takeChange(fields: string[]): ChangedPath | null {
  const letter = fields.pop() ?? "";
  const renamed = /^R\d+$/.test(letter);
  const status = renamed ? "renamed" : STATUS[letter];
  const from = renamed ? fields.pop() : "";
  const path = fields.pop();
  if (status === undefined || from === undefined || path === undefined)
    return null;
  return renamed ? { status, path, from } : { status, path };
}

/** The changes in a NUL-separated list, by their names' bytes; null when it is not such a list. */
function parseChanges(listed: string): ChangedPath[] | null {
  const fields = listed.split("\0");
  if (fields.pop() !== "") return null;
  fields.reverse();
  const changes: { bytes: Buffer; change: ChangedPath }[] = [];
  while (fields.length > 0) {
    const change = takeChange(fields);
    if (change === null) return null;
    changes.push({ bytes: Buffer.from(change.path), change });
  }
  return changes
    .sort((a, b) => Buffer.compare(a.bytes, b.bytes))
    .map(({ change }) => change);
}

/** Whether a tree can hold `path`: git stores no empty, `.` or `..` part and no NUL. */
const canBeInTree = (path: string): boolean =>
  !path.includes("\0") &&
  path.split("/").every((part) => !["", ".", ".."].includes(part));

/** What a tree holds at a path. */
type Entry =
  | { kind: "file"; id: string; size: number | null }
  | { kind: "submodule" | "other" };

/** One record of a `ls-tree -l -z` listing, without its terminating NUL. */
function entryRecord(listed: string): { path: string; entry: Entry } | null {
  const cut = listed.indexOf("\t");
  if (cut < 0) return null;
  const prefix = listed.slice(0, cut);
  const path = listed.slice(cut + 1);
  const found = /^(\d{6}) (blob|commit|tree) ([0-9a-f]+)\s+(\d+|-|BAD)$/.exec(
    prefix,
  );
  if (found === null) return null;
  const [, mode = "", kind = "", id = "", size = ""] = found;
  if (kind === "blob" && mode.startsWith("100"))
    return {
      path,
      entry: {
        kind: "file",
        id,
        size: /^\d+$/.test(size) ? Number(size) : null,
      },
    };
  return {
    path,
    entry: { kind: mode === "160000" ? "submodule" : "other" },
  };
}

/** The entry git lists at `path`; null when it lists none. */
function entryIn(listed: string, path: string): Entry | null {
  if (!listed.endsWith(`\t${path}\0`)) return null;
  const parsed = entryRecord(listed.slice(0, -1));
  return parsed !== null && parsed.path === path ? parsed.entry : null;
}

/** How git states a commit: its identifier and size, then the raw object, whose parents are in order. */
const STATED_COMMIT =
  /^([0-9a-f]+) commit \d+\ntree ([0-9a-f]+)\n(?:parent ([0-9a-f]+)\n)?/;

/** Read commit `id` from its raw object; null when the object is another kind. Nothing is followed: a tag is not its commit. */
async function readCommit(
  git: Git,
  id: string,
): Promise<Outcome<Commit | null, "child-failed">> {
  const got = await git(["cat-file", "--batch"], { input: `${id}\n` });
  if (!got.ok) return got;
  const stated = Buffer.from(got.value.bytes).toString("latin1");
  if (stated === `${id} missing\n`)
    return failed("child-failed", "the object is not there");
  const [, named, tree, firstParent] = STATED_COMMIT.exec(stated) ?? [];
  return ok(
    tree === undefined || named !== id
      ? null
      : { tree, firstParent: firstParent ?? null },
  );
}

/** Failures that name the repository and what could not be read, the cause kept for a log. A path on this host is never in a reason. */
interface Says {
  unreadable: (
    what: string,
    failure?: Failure,
  ) => { ok: false; failure: Failure<"unreadable"> };
  invalid: (what: string) => { ok: false; failure: Failure<"invalid"> };
}

/** What the reads of one comparison share. */
interface Source {
  git: Git;
  /** A failure that is a property of the two commits. */
  unreadable: Says["unreadable"];
  /** A failure of git's own, which `gitFailure` then answers. */
  gitFailed: Says["unreadable"];
  trees: { base: string; head: string };
}

async function changedPaths(
  source: Source,
): Promise<Outcome<ChangedPath[], "unreadable">> {
  const { git, trees, unreadable, gitFailed } = source;
  const got = await git([...COMPARE, trees.base, trees.head]);
  if (!got.ok)
    return gitFailed("the changed paths could not be read", got.failure);
  if (got.value.more)
    return unreadable("the list of changed paths is too long");
  const listed = exactText(got.value.bytes);
  if (listed === null) return unreadable("a changed path is not valid UTF-8");
  const changes = parseChanges(listed);
  return changes === null
    ? gitFailed("the list of changed paths has another form")
    : ok(changes);
}

/** The tree of a commit a caller may name, whatever it passes. */
const treeOf = ({ trees }: Source, revision: "base" | "head"): string =>
  revision === "head" ? trees.head : trees.base;

/** The text git lists for `paths` at `revision`, or why it could not be read. */
async function listedAt(
  source: Source,
  revision: "base" | "head",
  paths: readonly string[],
): Promise<Outcome<string, "unreadable">> {
  const { git, unreadable, gitFailed } = source;
  const listed = await git([
    "--literal-pathspecs",
    "ls-tree",
    "-z",
    "-l",
    treeOf(source, revision),
    "--",
    ...paths,
  ]);
  if (!listed.ok)
    return gitFailed(
      `a path at the ${revision} could not be looked up`,
      listed.failure,
    );
  // Cut or decoded loosely, an entry would read as no entry or as another path's.
  if (listed.value.more)
    return unreadable(`the entry of a path at the ${revision} is too long`);
  const text = exactText(listed.value.bytes);
  return text === null
    ? unreadable(`the entry of a path at the ${revision} is not valid UTF-8`)
    : ok(text);
}

/** What the tree of `revision` holds at `path`. */
async function entryAt(
  source: Source,
  revision: "base" | "head",
  path: string,
): Promise<Outcome<Entry | null, "unreadable">> {
  const listed = await listedAt(source, revision, [path]);
  return listed.ok ? ok(entryIn(listed.value, path)) : listed;
}

/** A path's parents, closest first. */
function* parentPaths(path: string): Generator<string> {
  for (
    let end = path.lastIndexOf("/");
    end > 0;
    end = path.lastIndexOf("/", end - 1)
  ) {
    yield path.slice(0, end);
  }
}

/** What the tree holds at `path`, or a submodule when the path leads into one: its closest parent that is there decides. */
async function entryOrSubmodule(
  source: Source,
  revision: "base" | "head",
  path: string,
): ReturnType<typeof entryAt> {
  const own = await entryAt(source, revision, path);
  if (!own.ok || own.value !== null) return own;
  for (const name of parentPaths(path)) {
    const parent = await entryAt(source, revision, name);
    if (!parent.ok) return parent;
    if (parent.value !== null)
      return ok(parent.value.kind === "submodule" ? parent.value : null);
  }
  return ok(null);
}

/** How many paths one targeted `ls-tree` lookup carries in its arguments. */
const LOOKUP_BATCH = 64;

/** How many bytes of paths one lookup carries; a longer path still goes alone. */
const LOOKUP_BYTES = 16 * 1024;

/** How many names a path has, its own included. */
const depthOf = (path: string): number => path.split("/").length;

/**
 * Lookups for `paths` that git answers exactly. Two paths of one depth never
 * contain each other: a path and one inside it in the same lookup would make
 * git list other entries of that directory, or omit the directory itself.
 */
function lookupBatches(paths: readonly string[]): string[][] {
  const byDepth = new Map<number, string[]>();
  for (const path of paths) {
    const same = byDepth.get(depthOf(path));
    if (same === undefined) byDepth.set(depthOf(path), [path]);
    else same.push(path);
  }
  const batches: string[][] = [];
  for (const same of byDepth.values()) {
    let batch: string[] = [];
    let bytes = 0;
    for (const path of same) {
      const size = Buffer.byteLength(path) + 1;
      if (
        batch.length === LOOKUP_BATCH ||
        (batch.length > 0 && bytes + size > LOOKUP_BYTES)
      ) {
        batches.push(batch);
        batch = [];
        bytes = 0;
      }
      batch.push(path);
      bytes += size;
    }
    if (batch.length > 0) batches.push(batch);
  }
  return batches;
}

/** The entries git lists at `paths`, in as few targeted lookups as arguments allow. */
async function entriesAt(
  source: Source,
  revision: "base" | "head",
  paths: readonly string[],
): Promise<Outcome<Map<string, Entry>, "unreadable">> {
  // A name no tree can hold is not-found for its own path; sent to git it
  // could fail the whole lookup and lose the answers of valid siblings.
  const unique = [...new Set(paths)].filter(canBeInTree);
  const entries = new Map<string, Entry>();
  for (const some of lookupBatches(unique)) {
    const listed = await listedAt(source, revision, some);
    if (!listed.ok) return listed;
    for (const record of listed.value.split("\0").slice(0, -1)) {
      const parsed = entryRecord(record);
      if (parsed !== null) entries.set(parsed.path, parsed.entry);
    }
  }
  return ok(entries);
}

async function readFile(
  source: Source,
  revision: "base" | "head",
  path: string,
  maxBytes: number,
): ReturnType<History["readFile"]> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new Defect("a file is read up to a whole number of bytes");
  const absent = failed("not-found", `no such file at the ${revision}`);
  if (!canBeInTree(path)) return absent;
  const entry = await entryOrSubmodule(source, revision, path);
  if (!entry.ok) return entry;
  if (entry.value === null) return absent;
  if (entry.value.kind !== "file")
    return source.unreadable(`a path at the ${revision} is no regular file`);
  const mostBytes = Math.min(maxBytes, MOST_BYTES);
  const got = await source.git(["cat-file", "blob", entry.value.id], {
    mostBytes,
  });
  return got.ok
    ? ok({ bytes: got.value.bytes, truncated: got.value.more })
    : source.gitFailed(
        `a file at the ${revision} could not be read`,
        got.failure,
      );
}

/** A name in a tree with the object it stands for, and a file's size, which git does not know of one this clone lacks. */
interface TreeEntry extends ListedFile {
  id: string;
  size: number | null;
}

/** One entry of a recursive listing: its mode, kind, object, size (padded, and `-` for a submodule) and name. */
const LISTED_ENTRY =
  /^(\d{6}) (?:blob|commit) ([0-9a-f]+) +(\d+|-|BAD)\t([\s\S]+)$/;

function parseEntry(listed: string): TreeEntry | null {
  const [, mode = "", id = "", size = "", path] =
    LISTED_ENTRY.exec(listed) ?? [];
  if (path === undefined) return null;
  const kind = { "160000": "submodule", "120000": "link" } as const;
  return {
    path,
    kind: kind[mode as keyof typeof kind] ?? "file",
    id,
    size: /^\d/.test(size) ? Number(size) : null,
  };
}

/** Every entry of the tree of `revision`, its directories walked. */
async function treeEntries(
  source: Source,
  revision: "base" | "head",
): Promise<Outcome<TreeEntry[], "unreadable">> {
  const { git, unreadable, gitFailed } = source;
  const what = `the list of files at the ${revision}`;
  const tree = treeOf(source, revision);
  const got = await git(["ls-tree", "-r", "-l", "-z", tree]);
  if (!got.ok) return gitFailed(`${what} could not be read`, got.failure);
  if (got.value.more) return unreadable(`${what} is too long`);
  const listed = exactText(got.value.bytes);
  if (listed === null)
    return unreadable(`a path at the ${revision} is not valid UTF-8`);
  const entries = listed.split("\0").slice(0, -1).map(parseEntry);
  const known = entries.filter((entry) => entry !== null);
  return known.length === entries.length
    ? ok(known)
    : gitFailed(`${what} has another form`);
}

async function listFiles(
  source: Source,
  revision: "base" | "head",
): ReturnType<History["listFiles"]> {
  const entries = await treeEntries(source, revision);
  return entries.ok
    ? ok(entries.value.map(({ path, kind }) => ({ path, kind })))
    : entries;
}

/** The contents git wrote for `files`, in their order, by identifier; null when it wrote anything else. */
function parseContents(
  written: Uint8Array,
  files: ReadonlyMap<string, number>,
): Map<string, Uint8Array> | null {
  const bytes = Buffer.from(
    written.buffer,
    written.byteOffset,
    written.byteLength,
  );
  const contents = new Map<string, Uint8Array>();
  let at = 0;
  for (const [id, size] of files) {
    const start = bytes.indexOf("\n", at) + 1;
    if (bytes.toString("latin1", at, start) !== `${id} blob ${size}\n`)
      return null;
    contents.set(id, bytes.subarray(start, start + size));
    // A line feed of git's own ends each content.
    at = start + size + 1;
  }
  return at === bytes.length ? contents : null;
}

/** The content of each of `files` (identifiers with their sizes), through one command whose whole output is known to fit. */
async function readContents(
  { git, gitFailed }: Source,
  revision: "base" | "head",
  files: ReadonlyMap<string, number>,
): Promise<Outcome<Map<string, Uint8Array>, "unreadable">> {
  if (files.size === 0) return ok(new Map());
  const heads = [...files].map(([id, size]) => `${id} blob ${size}\n`);
  const sizes = [...files.values()].reduce((sum, size) => sum + size + 1, 0);
  const got = await git(["cat-file", "--batch", "--buffer"], {
    input: [...files.keys(), ""].join("\n"),
    mostBytes: heads.join("").length + sizes,
  });
  const contents = got.ok ? parseContents(got.value.bytes, files) : null;
  return contents === null
    ? gitFailed(
        `a file at the ${revision} could not be read`,
        got.ok ? undefined : got.failure,
      )
    : ok(contents);
}

const wholeBytes = (most: number): boolean =>
  Number.isSafeInteger(most) && most >= 0;

type Looked =
  | { kind: "file"; id: string; size: number }
  | { kind: "too-large" }
  | { kind: "not-found" }
  | { kind: "no-file" };

/** A submodule that contains an absent path, if it is the closest parent in the tree. */
function submoduleParent(
  path: string,
  found: ReadonlyMap<string, Entry>,
  parents: ReadonlyMap<string, Entry>,
): Entry | undefined {
  for (const name of parentPaths(path)) {
    const parent = found.get(name) ?? parents.get(name);
    if (parent !== undefined)
      return parent.kind === "submodule" ? parent : undefined;
  }
  return undefined;
}

/** Parents to look up, stopping at an entry already known or a parent already queued. */
function unknownParents(
  missing: ReadonlySet<string>,
  found: ReadonlyMap<string, Entry>,
): string[] {
  const names = new Set<string>();
  for (const path of missing) {
    for (const name of parentPaths(path)) {
      if (found.has(name) || names.has(name)) break;
      names.add(name);
    }
  }
  return [...names];
}

/**
 * The entries of the unknown parents of absent paths, shallowest first. A
 * parent under one that is absent, a file or a submodule is not looked up:
 * the closest parent that is there already decides.
 */
async function parentEntries(
  source: Source,
  revision: "base" | "head",
  missing: ReadonlySet<string>,
  found: ReadonlyMap<string, Entry>,
): Promise<Outcome<Map<string, Entry>, "unreadable">> {
  const names = unknownParents(missing, found);
  const entries = new Map<string, Entry>();
  const depths = [...new Set(names.map(depthOf))].sort((a, b) => a - b);
  for (const depth of depths) {
    const some = names.filter((name) => {
      if (depthOf(name) !== depth) return false;
      const up = name.slice(0, name.lastIndexOf("/"));
      return (
        depth === 1 || (found.get(up) ?? entries.get(up))?.kind === "other"
      );
    });
    const listed = await entriesAt(source, revision, some);
    if (!listed.ok) return listed;
    for (const [name, entry] of listed.value) entries.set(name, entry);
  }
  return ok(entries);
}

/** What the tree entry means for a file read. */
function lookedAt(
  source: Source,
  revision: "base" | "head",
  entry: Entry | undefined,
  mostEach: number,
): Outcome<Looked, "unreadable"> {
  if (entry === undefined) return ok({ kind: "not-found" });
  if (entry.kind !== "file") return ok({ kind: "no-file" });
  if (entry.size === null)
    return source.gitFailed(`a file at the ${revision} could not be read`);
  return ok(
    entry.size > mostEach
      ? { kind: "too-large" }
      : { kind: "file", id: entry.id, size: entry.size },
  );
}

/** The unique blobs to read and their sizes, or the first lookup failure in path order. */
function sizesWithin(
  looked: readonly Outcome<Looked, "unreadable">[],
  mostTogether: number,
  source: Source,
  revision: "base" | "head",
): Outcome<Map<string, number>, "unreadable"> {
  const files = new Map<string, number>();
  let together = 0;
  for (const result of looked) {
    if (!result.ok) return result;
    const value = result.value;
    if (value.kind !== "file" || files.has(value.id)) continue;
    together += value.size;
    if (together > mostTogether)
      return source.unreadable(
        `the files asked for at the ${revision} are too large`,
      );
    files.set(value.id, value.size);
  }
  return ok(files);
}

/** One path's answer from its lookup and the contents read for the wave. */
function fileContent(
  result: Looked,
  contents: ReadonlyMap<string, Uint8Array>,
  source: Source,
  revision: "base" | "head",
): FileContent {
  switch (result.kind) {
    case "not-found":
      return failed("not-found", `no such file at the ${revision}`);
    case "no-file":
      return source.unreadable(`a path at the ${revision} is no regular file`);
    case "too-large":
      return failed("too-large", `a file at the ${revision} is too large`);
    case "file": {
      const bytes = contents.get(result.id);
      return bytes === undefined
        ? failed("too-large", `a file at the ${revision} is too large`)
        : ok(bytes);
    }
  }
}

/** Answers by path, in the order asked for. */
function contentsByPath(
  paths: readonly string[],
  looked: readonly Outcome<Looked, "unreadable">[],
  contents: ReadonlyMap<string, Uint8Array>,
  source: Source,
  revision: "base" | "head",
): Map<string, FileContent> {
  const answerByPath = new Map<string, FileContent>();
  for (let at = 0; at < paths.length; at++) {
    const path = paths[at];
    const result = looked[at];
    if (path === undefined || result === undefined) continue;
    answerByPath.set(
      path,
      result.ok
        ? fileContent(result.value, contents, source, revision)
        : result,
    );
  }
  return answerByPath;
}

async function readFiles(
  source: Source,
  revision: "base" | "head",
  paths: readonly string[],
  most: MostBytes,
): ReturnType<History["readFiles"]> {
  if (!wholeBytes(most.each) || !wholeBytes(most.together))
    throw new Defect("files are read up to a whole number of bytes");
  // Look up only the paths asked for: a large repository or an unrelated
  // non-UTF-8 name elsewhere in the tree is no reason to refuse the read.
  const found = await entriesAt(source, revision, paths);
  if (!found.ok) return found;
  // Only an absent path needs a parent lookup to distinguish a submodule
  // from a missing file. Deduplicate those lookups and use the same batches.
  const missing = new Set(
    paths.filter((path) => canBeInTree(path) && !found.value.has(path)),
  );
  const parents = await parentEntries(source, revision, missing, found.value);
  if (!parents.ok) return parents;
  const looked = paths.map((path) =>
    lookedAt(
      source,
      revision,
      missing.has(path)
        ? submoduleParent(path, found.value, parents.value)
        : found.value.get(path),
      most.each,
    ),
  );
  const files = sizesWithin(looked, most.together, source, revision);
  if (!files.ok) return files;
  const contents = await readContents(source, revision, files.value);
  if (!contents.ok) return contents;
  return ok(contentsByPath(paths, looked, contents.value, source, revision));
}

/** Whether the two identifiers can name a commit and its parent at all; says what is wrong when not. */
function wrongIds(base: string, head: string): string | null {
  if (!COMMIT_ID.test(base) || !COMMIT_ID.test(head))
    return "base and head must be full lower-case commit identifiers";
  if (base.length !== head.length)
    return "base and head are identifiers of two different kinds";
  return null;
}

/** The temporary repository of one comparison. */
interface Temporary {
  dir: string;
  git: Git;
  close: () => void;
}

/** A new temporary directory, and the git that will run in it with only `objects` to read. */
function temporaryRepository(objects: string): Temporary {
  const dir = mkdtempSync(join(tmpdir(), "jig-history-"));
  const cleanup = registerCleanup(() =>
    rmSync(dir, { recursive: true, force: true }),
  );
  const env = gitEnvironment(objects);
  return {
    dir,
    git: (args, options = {}) =>
      runBounded(["git", `--git-dir=${dir}`, ...args], {
        cwd: dir,
        env,
        mostBytes: MOST_BYTES,
        deadlineMs: DEADLINE_MS,
        ...options,
      }),
    close: () => cleanup[Symbol.dispose](),
  };
}

/** Make the temporary repository, for identifiers of `base`'s kind, and answer the version of the git that did. */
async function prepare(
  { dir, git }: Temporary,
  { unreadable }: Says,
  base: string,
): Promise<Outcome<string, "unreadable">> {
  const stated = await git(["version"]);
  if (!stated.ok) return unreadable("git could not be run", stated.failure);
  const version = usableVersion(Buffer.from(stated.value.bytes).toString());
  if (version === null)
    return unreadable(
      `git ${OLDEST_GIT.join(".")} or newer is needed, which can be told to fetch no missing object`,
    );
  const made = await git([
    "init",
    "--quiet",
    "--bare",
    // A host's own template could bring attributes.
    "--template=",
    `--object-format=${base.length === 40 ? "sha1" : "sha256"}`,
    "--initial-branch=none",
    dir,
  ]);
  return made.ok
    ? ok(version)
    : unreadable("no temporary repository could be made", made.failure);
}

/** The trees of the two commits, once `base` is known to be the first parent of `head`. */
async function readTrees(
  git: Git,
  { unreadable, invalid }: Says,
  base: string,
  head: string,
): Promise<Outcome<Source["trees"], "unreadable" | "invalid">> {
  const after = await readCommit(git, head);
  if (!after.ok)
    return unreadable("the head commit could not be read", after.failure);
  if (after.value === null) return invalid("head is not a commit");
  if (after.value.firstParent !== base)
    return invalid("base is not the first parent of head");
  const before = await readCommit(git, base);
  if (!before.ok)
    return unreadable("the base commit could not be read", before.failure);
  if (before.value === null) return invalid("base is not a commit");
  return ok({ base: before.value.tree, head: after.value.tree });
}

/** Failures that name `repository` and never this host's path to it. */
const saying = (repository: string): Says => ({
  unreadable: (what, failure) =>
    failed("unreadable", `${repository}: ${what}`, failure),
  invalid: (what) => failed("invalid", `${repository}: ${what}`),
});

/** Git over the objects of a repository and nothing else of it, until it is closed. */
export interface BorrowedGit {
  git: Git;
  gitVersion: string;
  close: () => void;
}

/** Borrow the objects of the repository at `gitDir`, for identifiers of `id`'s kind. The caller closes what it gets. */
export async function borrowGit(input: {
  gitDir: string;
  repository: string;
  id: string;
}): Promise<Outcome<BorrowedGit, "unreadable">> {
  const says = saying(input.repository);
  const objects = objectsDirectory(input.gitDir);
  if (!objects.ok)
    return says.unreadable("its object store was not found", objects.failure);
  const made = attempt("no-room", "a temporary repository", () =>
    temporaryRepository(objects.value),
  );
  if (!made.ok)
    return says.unreadable(
      "no temporary repository could be made",
      made.failure,
    );
  const { git, close } = made.value;
  const version = await prepare(made.value, says, input.id);
  if (version.ok) return ok({ git, gitVersion: version.value, close });
  close();
  return version;
}

/** Open the change from `base` to `head`, which must be a commit and its first parent. `repository` names it in a failure, where this host's path to it has no place. */
export async function openHistory(input: {
  gitDir: string;
  repository: string;
  base: string;
  head: string;
}): Promise<Outcome<History, "unreadable" | "invalid">> {
  const { gitDir, repository, base, head } = input;
  const says = saying(repository);
  const wrong = wrongIds(base, head);
  if (wrong !== null) return says.invalid(wrong);
  const borrowed = await borrowGit({ gitDir, repository, id: base });
  if (!borrowed.ok) return borrowed;
  const { git, gitVersion, close } = borrowed.value;
  const read = await readTrees(git, says, base, head);
  if (!read.ok) {
    close();
    return read;
  }
  const trees = read.value;
  let broken: Failure<"unreadable"> | null = null;
  const source: Source = {
    git,
    unreadable: says.unreadable,
    gitFailed: (what, failure) => {
      const said = says.unreadable(what, failure);
      broken ??= said.failure;
      return said;
    },
    trees,
  };
  return ok({
    base,
    head,
    trees: Object.freeze({ ...trees }),
    gitVersion,
    changedPaths: () => changedPaths(source),
    listFiles: (revision) => listFiles(source, revision),
    readFile: (revision, path, maxBytes) =>
      readFile(source, revision, path, maxBytes),
    readFiles: (revision, paths, most) =>
      readFiles(source, revision, paths, most),
    gitFailure: () => broken,
    close,
  });
}
