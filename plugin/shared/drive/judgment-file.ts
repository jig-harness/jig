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
import { insideTop, MOST_LINKS } from "../repository-path.ts";

/** A file of the repository: git's name for it, below the repository's `top`. */
export interface RepositoryFile {
  top: string;
  path: string;
}

const tops = new Map<string, string>();

function topOf(root: string): string {
  const known = tops.get(root);
  if (known !== undefined) return known;
  const read = gitIn(root, ["rev-parse", "--show-toplevel"], process.env);
  if ("error" in read)
    throw new JigError(
      "config-invalid",
      `drive policy cannot find the repository of ${root}: ${read.error}`,
    );
  const top = read.out.replace(/\r?\n$/, "");
  tops.set(root, top);
  return top;
}

/**
 * The repository's configuration file, or `null` when `JIG_OVERLAY` names a
 * file outside the repository: that one is the host's own, which no pull
 * request can edit, and is read as it is.
 */
export function repositoryFile(root: string): RepositoryFile | null {
  const top = topOf(root);
  const overlay = nonEmpty(process.env.JIG_OVERLAY);
  const path = insideTop(top, resolve(overlay ?? join(root, OVERLAY_RELPATH)));
  return path === null ? null : { top, path };
}

/**
 * Why git does not list a file at `path` although `commit` leads to one, or
 * may: through a link or into a submodule. `null` when there is none.
 */
function outOfSight(
  { top, path }: RepositoryFile,
  commit: string,
): string | null {
  const rest = path.split("/");
  let at = ".";
  let links = 0;
  while (rest.length > 0) {
    const next = posix.join(at, rest.shift() as string);
    if (next === ".." || next.startsWith("../"))
      return `${path} lies behind a link out of the repository`;
    if (next === ".") {
      at = next;
      continue;
    }
    const listed = gitIn(
      top,
      ["ls-tree", "--full-tree", `${commit}^{commit}`, "--", next],
      process.env,
    );
    if ("error" in listed) return listed.error;
    const mode = listed.out.slice(0, 6);
    if (mode === "160000") return `${path} lies in a submodule`;
    if (mode === "120000") {
      const link = gitIn(
        top,
        ["cat-file", "blob", `${commit}:${next}`],
        process.env,
      );
      if ("error" in link) return link.error;
      if (win32.isAbsolute(link.out))
        return `${path} lies behind a link out of the repository`;
      if (++links > MOST_LINKS) return `${path} lies behind links in a circle`;
      rest.unshift(...link.out.split("/"));
      continue;
    }
    if (mode !== "040000")
      return mode !== "" && rest.length === 0
        ? `${path} lies behind a linked folder`
        : null;
    at = next;
  }
  return null;
}

/**
 * Why the judging commit's lack of the file cannot mean "nothing is
 * configured", or `null` when it does: a repository that has no configuration
 * yet. A file that somebody named, that the commit leads to, or that lies in
 * the checkout unknown to git, was meant to configure the drive. Without it
 * the drive would ask for no reviewer and no check.
 */
export function absenceReason(
  file: RepositoryFile,
  commit: string,
): string | null {
  const { top, path } = file;
  const hidden = outOfSight(file, commit);
  if (hidden !== null) return hidden;
  if (nonEmpty(process.env.JIG_OVERLAY) !== undefined)
    return `JIG_OVERLAY names ${path}, which is not committed there`;
  if (!existsSync(join(top, path))) return null;
  const known = gitIn(top, ["ls-files", "--", path], process.env);
  if ("error" in known) return known.error;
  return known.out.trim() === ""
    ? `${path} is in the checkout, but git does not track it there`
    : null;
}
