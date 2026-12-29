/** Whether a path belongs to the repository, where a pull request can edit it, or to the host. */
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { swallow } from "./errors.ts";

/** Where `path` really is; its parent's real place when it does not exist. */
function located(path: string): string {
  try {
    return realpathSync(path);
  } catch (err) {
    swallow(err, "the path is not on disk; its parent says where it would be");
  }
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch (err) {
    swallow(err, "nor is its parent; the path is taken as written");
    return path;
  }
}

/** `path` (absolute) as git names it below `top`, or `null` when it lies outside. */
export function insideTop(top: string, path: string): string | null {
  // As written first: a link inside the repository is the repository's.
  for (const [from, to] of [
    [top, path],
    [located(top), located(path)],
  ] as const) {
    const rel = relative(from, to);
    if (
      rel !== "" &&
      rel !== ".." &&
      !rel.startsWith(`..${sep}`) &&
      !isAbsolute(rel)
    )
      return rel.split(sep).join("/");
  }
  return null;
}
