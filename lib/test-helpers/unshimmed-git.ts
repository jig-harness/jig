// The git a test stand-in forwards to. Inside a drive pass the first `git` on
// PATH is the pass-guard shim, which searches PATH again and finds the
// stand-in: each then calls the other, one more waiting process per round,
// until the host is out of memory. A shim from a release before the guard
// against this is still what a pass runs a branch's tests under, so a test
// looks past it here.
import { existsSync, realpathSync } from "node:fs";
import { basename, delimiter, join } from "node:path";

function resolved(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** Whether `dir` is a pass-guard shim directory: the installer's name and the files it writes there. */
function isShimDirectory(dir: string): boolean {
  const real = resolved(dir === "" ? "." : dir);
  return (
    basename(real).startsWith("jig-pass-guard-") &&
    existsSync(join(real, "config.json")) &&
    existsSync(join(real, "bunfig.toml"))
  );
}

/** `Bun.which("git")` on `path`, never a pass-guard shim. */
export function unshimmedGit(path = process.env.PATH ?? ""): string | null {
  const unshimmed = path
    .split(delimiter)
    .filter((dir) => !isShimDirectory(dir))
    .join(delimiter);
  return Bun.which("git", { PATH: unshimmed });
}

class UnshimmedGitError extends Error {}

/** The same, for a stand-in that spawns it: never a bare name that would search the stand-in's own directory again. */
export function requireUnshimmedGit(path?: string): string {
  const git = unshimmedGit(path);
  if (git === null)
    throw new UnshimmedGitError(
      "no git on PATH outside a pass-guard shim directory",
    );
  return git;
}
