/**
 * Borrows the object store of a source repository into an empty temporary bare
 * repository, running isolated Git commands with a clean environment, byte
 * bound, per-command deadline and cancellation propagation.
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
  type Failure,
  failed,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { type Bounded, combineSignals, runBounded } from "./bounded-child.ts";

/** The deadline of one git command. */
const DEADLINE_MS = 60_000;
/** The most bytes kept of one git command's output, a file's content included. */
export const MOST_BYTES = 16 * 1024 * 1024;
/** The first git with `GIT_NO_LAZY_FETCH`, without which a partial clone would fetch a missing object. */
const OLDEST_GIT = [2, 45] as const;

/** A git command's output, or why there is none. */
export type Git = (
  args: string[],
  options?: { input?: string; mostBytes?: number; signal?: AbortSignal },
) => Promise<Outcome<Bounded, "child-failed">>;

/** Git over the objects of a repository and nothing else of it, until it is closed. */
export interface BorrowedGit {
  git: Git;
  gitVersion: string;
  close: () => void;
}

/** Failures that name the repository and what could not be read, the cause kept for a log. A path on this host is never in a reason. */
export interface Says {
  unreadable: (
    what: string,
    failure?: Failure,
  ) => { ok: false; failure: Failure<"unreadable"> };
  invalid: (what: string) => { ok: false; failure: Failure<"invalid"> };
}

/** Failures that name `repository` and never this host's path to it. */
export const saying = (repository: string): Says => ({
  unreadable: (what, failure) =>
    failed("unreadable", `${repository}: ${what}`, failure),
  invalid: (what) => failed("invalid", `${repository}: ${what}`),
});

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

/** The temporary repository of one comparison. */
interface Temporary {
  dir: string;
  git: Git;
  close: () => void;
}

/** A new temporary directory, and the git that will run in it with only `objects` to read. */
function temporaryRepository(objects: string, signal?: AbortSignal): Temporary {
  const dir = mkdtempSync(join(tmpdir(), "jig-history-"));
  const cleanup = registerCleanup(() =>
    rmSync(dir, { recursive: true, force: true }),
  );
  const env = gitEnvironment(objects);
  return {
    dir,
    git: (args, options = {}) => {
      const stop = combineSignals(signal, options.signal);
      return runBounded(["git", `--git-dir=${dir}`, ...args], {
        cwd: dir,
        env,
        mostBytes: MOST_BYTES,
        deadlineMs: DEADLINE_MS,
        ...options,
        ...(stop === undefined ? {} : { signal: stop }),
      });
    },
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

/** Borrow the objects of the repository at `gitDir`, for identifiers of `id`'s kind. The caller closes what it gets. */
export async function borrowGit(input: {
  gitDir: string;
  repository: string;
  id: string;
  signal?: AbortSignal;
}): Promise<Outcome<BorrowedGit, "unreadable">> {
  const says = saying(input.repository);
  if (input.signal?.aborted) return says.unreadable("cancelled");
  const objects = objectsDirectory(input.gitDir);
  if (!objects.ok)
    return says.unreadable("its object store was not found", objects.failure);
  const made = attempt("no-room", "a temporary repository", () =>
    temporaryRepository(objects.value, input.signal),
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
