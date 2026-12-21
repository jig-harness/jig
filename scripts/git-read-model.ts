// Scope: the immutable git state a check may read, held by the read audit
// (scripts/trace-reads.ts). `GIT_READ_MODELS` in scripts/gates-scope.ts names
// a commit and the paths a check reads at it; this module decides whether one
// traced git command stays inside that model.
import { posix } from "node:path";
import type { GitReadModel } from "./scope-inputs.ts";

/** Global options git takes before its subcommand, each with its value. */
export const GIT_VALUED = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
]);

/**
 * Whether `argv` is `git show <revision>:<path>` (or its `cat-file` form)
 * reading only the immutable commit and paths `model` declares. A mutable
 * ref, another commit or an undeclared path is not covered.
 */
export function immutableGitRead(
  argv: readonly string[],
  model: GitReadModel | undefined,
): boolean {
  if (!model || !argv.length) return false;
  if (posix.basename(argv[0] as string) !== "git") return false;
  let i = 1;
  while (i < argv.length && (argv[i] as string).startsWith("-"))
    i += GIT_VALUED.has(argv[i] as string) ? 2 : 1;
  const command = argv[i];
  const options = argv.slice(i + 1).filter((arg) => !arg.startsWith("-"));
  if (command === "show") {
    if (options.length !== 1) return false;
  } else if (command === "cat-file") {
    if (options.length !== 2 || options[0] !== "blob") return false;
    options.shift();
  } else return false;
  const spec = options[0] as string;
  const colon = spec.indexOf(":");
  if (colon < 0) return false;
  const revision = spec.slice(0, colon);
  const path = spec.slice(colon + 1);
  return (
    revision.length >= 7 &&
    model.revision.startsWith(revision) &&
    model.paths.includes(path)
  );
}
