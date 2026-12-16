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

export interface History {
  readonly base: string;
  readonly head: string;
  /** The version of the git that answers, such as `2.53.0`. */
  readonly gitVersion: string;
  /** Every path that differs between the two commits, in the order of their names' bytes. */
  changedPaths(): Promise<Outcome<ChangedPath[], "unreadable">>;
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
type Git = (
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
type Entry = { kind: "file"; id: string } | { kind: "submodule" | "other" };

/** The entry git lists at `path`; null when it lists none. */
function entryIn(listed: string, path: string): Entry | null {
  if (!listed.endsWith(`\t${path}\0`)) return null;
  const id = /^100\d{3} blob ([0-9a-f]+)\t/.exec(listed)?.[1];
  if (id !== undefined) return { kind: "file", id };
  return { kind: listed.startsWith("160000 ") ? "submodule" : "other" };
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

/** What the tree of `revision` holds at `path`. */
async function entryAt(
  { git, trees, unreadable, gitFailed }: Source,
  revision: "base" | "head",
  path: string,
): Promise<Outcome<Entry | null, "unreadable">> {
  const listed = await git([
    "--literal-pathspecs",
    "ls-tree",
    "-z",
    revision === "head" ? trees.head : trees.base,
    "--",
    path,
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
    : ok(entryIn(text, path));
}

/** What the tree holds at `path`, or a submodule when the path leads into one: its closest parent that is there decides. */
async function entryOrSubmodule(
  source: Source,
  revision: "base" | "head",
  path: string,
): ReturnType<typeof entryAt> {
  const own = await entryAt(source, revision, path);
  if (!own.ok || own.value !== null) return own;
  for (
    let end = path.lastIndexOf("/");
    end > 0;
    end = path.lastIndexOf("/", end - 1)
  ) {
    const parent = await entryAt(source, revision, path.slice(0, end));
    if (!parent.ok) return parent;
    if (parent.value !== null)
      return ok(parent.value.kind === "submodule" ? parent.value : null);
  }
  return own;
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

/** What has to hold before anything is read: a git that can be used, and two commits that are a change. */
async function begin(
  temporary: Temporary,
  says: Says,
  base: string,
  head: string,
): Promise<
  Outcome<
    { gitVersion: string; trees: Source["trees"] },
    "unreadable" | "invalid"
  >
> {
  const version = await prepare(temporary, says, base);
  if (!version.ok) return version;
  const trees = await readTrees(temporary.git, says, base, head);
  return trees.ok
    ? ok({ gitVersion: version.value, trees: trees.value })
    : trees;
}

/** Open the change from `base` to `head`, which must be a commit and its first parent. `repository` names it in a failure, where this host's path to it has no place. */
export async function openHistory(input: {
  gitDir: string;
  repository: string;
  base: string;
  head: string;
}): Promise<Outcome<History, "unreadable" | "invalid">> {
  const { gitDir, repository, base, head } = input;
  const says: Says = {
    unreadable: (what, failure) =>
      failed("unreadable", `${repository}: ${what}`, failure),
    invalid: (what) => failed("invalid", `${repository}: ${what}`),
  };
  const wrong = wrongIds(base, head);
  if (wrong !== null) return says.invalid(wrong);
  const objects = objectsDirectory(gitDir);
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
  const begun = await begin(made.value, says, base, head);
  if (!begun.ok) {
    close();
    return begun;
  }
  const { gitVersion, trees } = begun.value;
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
    gitVersion,
    changedPaths: () => changedPaths(source),
    readFile: (revision, path, maxBytes) =>
      readFile(source, revision, path, maxBytes),
    gitFailure: () => broken,
    close,
  });
}
