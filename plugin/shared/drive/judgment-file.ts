/**
 * The configuration file that judges a drive's pull request: which file of
 * the repository it is, and why it may be missing at the commit that judges.
 *
 * Where the file lies follows from what the host wrote (the repository root,
 * `JIG_OVERLAY`) and from the judging commit alone. The checkout holds the
 * pull request, which could otherwise move the file out of sight with a link.
 */
import { existsSync } from "node:fs";
import { join, posix, resolve, win32 } from "node:path";
import { gitIn } from "../autonomy.ts";
import { nonEmpty, OVERLAY_RELPATH } from "../config-layers.ts";
import { JigError } from "../errors.ts";
import { insideTop, linksOnTheWay, MOST_LINKS } from "../repository-path.ts";

/** A file of the repository: git's name for it, below the repository's `top`. */
export interface RepositoryFile {
  top: string;
  path: string;
}

/** What git prints in `root`; a call that fails stops the drive with its reason. */
function gitOutput(root: string, ...args: string[]): string {
  const read = gitIn(root, args, process.env);
  if ("error" in read)
    throw new JigError(
      "config-invalid",
      `drive policy cannot read the repository of ${root}: ${read.error}`,
    );
  return read.out;
}

const tops = new Map<string, string>();

/**
 * Whether `folder` lies in the pull request's repository: the one that holds
 * the judging `commit`, or the one the drive runs in, whose checkout may not
 * have fetched that commit yet. Worktrees share one store.
 */
function inJudgedRepository(folder: string, commit: string): boolean {
  const holds = ["cat-file", "-e", `${commit}^{commit}`];
  if ("out" in gitIn(folder, holds, process.env)) return true;
  const [store, ours] = [folder, process.cwd()].map((place) =>
    gitIn(
      place,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      process.env,
    ),
  );
  return (
    store !== undefined &&
    ours !== undefined &&
    "out" in store &&
    "out" in ours &&
    store.out === ours.out
  );
}

/**
 * Where to ask for the repository of `root`. A link on the way that the pull
 * request's repository tracks may be the pull request's, and lead to another
 * checkout, so it is not followed. A link that nothing tracks, or another
 * repository does, is the host's.
 */
function repositoryFolder(root: string, commit: string): string {
  for (const { folder, name } of linksOnTheWay(root)) {
    const tracked = gitIn(folder, ["ls-files", "--", name], process.env);
    if (!("out" in tracked) || tracked.out === "") continue;
    if (inJudgedRepository(folder, commit)) return folder;
  }
  return root;
}

function topOf(root: string, commit: string): string {
  const key = `${root}\0${commit}`;
  const known = tops.get(key);
  if (known !== undefined) return known;
  const folder = repositoryFolder(root, commit);
  const top = gitOutput(folder, "rev-parse", "--show-toplevel").replace(
    /\r?\n$/,
    "",
  );
  tops.set(key, top);
  return top;
}

/**
 * The configuration file of the repository that holds the judging `commit`, or
 * `null` when `JIG_OVERLAY` names a
 * file outside the repository: that one is the host's own, which no pull
 * request can edit, and is read as it is.
 */
export function repositoryFile(
  root: string,
  commit: string,
): RepositoryFile | null {
  const top = topOf(root, commit);
  const overlay = nonEmpty(process.env.JIG_OVERLAY);
  const path = insideTop(top, resolve(overlay ?? join(root, OVERLAY_RELPATH)));
  return path === null ? null : { top, path };
}

type Entry =
  | { kind: "folder" | "file" | "nothing" }
  | { kind: "link"; target: string }
  /** Whatever lies there is not in this repository at that commit. */
  | { kind: "elsewhere"; by: string };

const OUTSIDE: Entry = {
  kind: "elsewhere",
  by: "a link out of the repository",
};

/** What `commit` holds at `path`, from the repository's top; a link is not followed. */
function entryAt(top: string, commit: string, path: string): Entry {
  if (path === ".") return { kind: "folder" };
  if (/^\.\.(?:\/|$)/.test(path)) return OUTSIDE;
  const tree = `${commit}^{commit}`;
  const listed = gitOutput(top, "ls-tree", "--full-tree", tree, "--", path);
  switch (listed.slice(0, 6)) {
    case "":
      return { kind: "nothing" };
    case "040000":
      return { kind: "folder" };
    case "160000":
      return { kind: "elsewhere", by: "a submodule" };
    case "120000": {
      const target = gitOutput(top, "cat-file", "blob", `${commit}:${path}`);
      return win32.isAbsolute(target) ? OUTSIDE : { kind: "link", target };
    }
    default:
      return { kind: "file" };
  }
}

/**
 * What hides a file at `path` from git although `commit` leads to one, or may:
 * a link or a submodule on the way. `null` when there is no such file.
 */
function hiddenBy(
  { top, path }: RepositoryFile,
  commit: string,
): string | null {
  const rest = path.split("/");
  let at = ".";
  let links = 0;
  // How many parts lie beyond the target of every link that was followed.
  let beyond = Number.POSITIVE_INFINITY;
  while (links <= MOST_LINKS) {
    const name = rest.shift();
    if (name === undefined) return null;
    const next = posix.join(at, name);
    const entry = entryAt(top, commit, next);
    switch (entry.kind) {
      case "folder":
        at = next;
        break;
      case "link":
        links++;
        beyond = Math.min(beyond, rest.length);
        rest.unshift(...entry.target.split("/"));
        break;
      case "elsewhere":
        return entry.by;
      case "file":
        return rest.length === 0 ? "a link" : null;
      default:
        // A folder that lacks the file is harmless; a link to nothing may
        // lead to one that git ignores.
        return rest.length >= beyond ? "a link that leads nowhere there" : null;
    }
  }
  return "links in a circle";
}

/**
 * Why the judging commit's lack of the file cannot mean "nothing is
 * configured", or `null` when it does: a repository that has no configuration
 * yet. A file that somebody named, that the commit leads to, or that lies in
 * the checkout unknown to git, was meant to configure the drive. Without it
 * the drive would ask for no reviewer and no check.
 */
function absenceReason(file: RepositoryFile, commit: string): string | null {
  const { top, path } = file;
  const hidden = hiddenBy(file, commit);
  if (hidden !== null) return `${path} lies behind ${hidden}`;
  if (nonEmpty(process.env.JIG_OVERLAY) !== undefined)
    return `JIG_OVERLAY names ${path}, which is not committed there`;
  if (!existsSync(join(top, path))) return null;
  return gitOutput(top, "ls-files", "--", path).trim() === ""
    ? `${path} is in the checkout, but git does not track it there`
    : null;
}

/** Stop the drive unless the lack of `file` at `commit`, of the `branch` branch, means that nothing is configured. */
export function requireNothingConfigured(
  file: RepositoryFile,
  commit: string,
  branch: string,
): void {
  const reason = absenceReason(file, commit);
  if (reason !== null)
    throw new JigError(
      "config-invalid",
      `the ${branch} branch has no configuration to judge by: ${reason}. Commit the file itself to that branch, or let JIG_OVERLAY name a file outside the repository`,
    );
}
