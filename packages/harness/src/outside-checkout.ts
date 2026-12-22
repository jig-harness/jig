// Scope: whether a program lies inside a git checkout, where a branch change
// or a worktree clean-up could replace or remove it. The path as written and
// the file it resolves to both count.
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { swallow } from "../../../plugin/shared/errors.ts";

/** Whether a directory above `path` (itself included) holds a `.git`. */
function underCheckout(path: string): boolean {
  for (let at = dirname(path); ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return true;
    if (dirname(at) === at) return false;
  }
}

/** Whether `path`, or the file it resolves to, lies inside a git checkout; a path that does not resolve is inside none it can be shown to be in. */
export function insideCheckout(path: string): boolean {
  if (underCheckout(path)) return true;
  try {
    return underCheckout(realpathSync(path));
  } catch (error) {
    swallow(
      error,
      "a path that does not resolve has no checkout to be shown in",
    );
    return false;
  }
}
