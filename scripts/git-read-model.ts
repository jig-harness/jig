// Scope: the immutable git state a check may read, held by the read audit
// (scripts/trace-reads.ts) and by the planner (scripts/gates-scope.ts).
// `GIT_READ_MODELS` in scripts/gates-scope.ts names a commit and the paths a
// check reads at it; this module decides whether one traced git command stays
// inside that model, and whether the checkout holds what the model names.
import { posix } from "node:path";
import type { GitReadModel } from "./scope-inputs.ts";

/** A full object id, which git resolves without consulting refs or abbreviations. */
const FULL_ID = /^[0-9a-f]{40}$/;

/** The one global option a modelled read takes: a replace ref cannot change what it reads. */
const NO_REPLACE = "--no-replace-objects";

/** The `<revision>:<path>` operand of a covered read, or undefined. */
function operand(rest: readonly string[]): string | undefined {
  const [command, ...args] = rest;
  if (command === "show" && args.length === 2 && args[1] === "--")
    return args[0];
  if (command === "cat-file" && args.length === 2 && args[0] === "blob")
    return args[1];
  return undefined;
}

/**
 * Whether `argv` is exactly `git --no-replace-objects show <revision>:<path> --`
 * (or `git --no-replace-objects cat-file blob <revision>:<path>`), with the
 * full commit id and one path `model` declares. Any other option, an
 * abbreviated or other commit, a ref or an undeclared path is not covered.
 */
export function immutableGitRead(
  argv: readonly string[],
  model: GitReadModel | undefined,
): boolean {
  if (!model || !FULL_ID.test(model.revision)) return false;
  if (posix.basename(argv[0] ?? "") !== "git" || argv[1] !== NO_REPLACE)
    return false;
  const spec = operand(argv.slice(2));
  return model.paths.some((path) => spec === `${model.revision}:${path}`);
}

/**
 * Whether the repository at `root` can read every object `model` reads,
 * without fetching: a shallow or partial clone can hold the base without the
 * pinned commit, and an object can be present yet unreadable. Each blob is
 * read in full, as the check reads it, with lazy fetching from a promisor
 * remote off, so the probe neither contacts a remote nor changes the object
 * database. A git too old to know `--no-lazy-fetch` fails the probe, so the
 * check runs.
 */
export function modelAvailable(root: string, model: GitReadModel): boolean {
  if (!FULL_ID.test(model.revision)) return false;
  return model.paths.every(
    (path) =>
      Bun.spawnSync(
        [
          "git",
          "-C",
          root,
          "--no-lazy-fetch",
          NO_REPLACE,
          "cat-file",
          "blob",
          `${model.revision}:${path}`,
        ],
        // Its answer is the exit status; what it prints is not read.
        { stdout: "ignore", stderr: "pipe" },
      ).exitCode === 0,
  );
}
