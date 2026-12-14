// The git a test stand-in forwards to. Inside a drive pass the first `git` on
// PATH is the pass-guard shim, which searches PATH again and finds the
// stand-in: each then calls the other, one more waiting process per round,
// until the host is out of memory. A shim from a release before the guard
// against this is still what a pass runs a branch's tests under, so a test
// looks past it here.
import { basename, delimiter } from "node:path";

/** `Bun.which("git")` on `path`, never a pass-guard shim. */
export function unshimmedGit(path = process.env.PATH ?? ""): string | null {
  const unshimmed = path
    .split(delimiter)
    .filter((dir) => !basename(dir).startsWith("jig-pass-guard-"))
    .join(delimiter);
  return Bun.which("git", { PATH: unshimmed });
}
