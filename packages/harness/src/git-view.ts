// Scope: the git directory an isolated agent sees in place of the real one.
// The real one is shared with the person's checkout and every other worktree:
// its configuration can hold a credential, and a hook or a setting written
// there would run outside the isolation. The agent gets a directory of its
// own with the commit it works on, the index and the ignore rules, and reads
// the repository's objects through it. It can stage and commit there; nothing
// of that reaches the repository.
import { mkdirSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { readRegularSync } from "./bounded.ts";
import type { CheckedOut } from "./checkout.ts";
import { ok, type Outcome, refuse } from "./refusal.ts";

const CONFIG = `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tattributesFile = ${devNull}\n`;
/** A branch whose name is also a plain path below `refs/heads`. */
const BRANCH = /^refs\/heads\/(?!.*(?:\.\.|\/\/|\/$))[^\s\p{Cc}~^:?*[\\]+$/u;
const LINKED = /^worktrees\/[^/]+$/;

const MOST_BYTES = 64 << 20;

/** Copies a regular file, following no link; gives why it could not, and nothing when there is none. */
function copyProblem(from: string, to: string): string | undefined {
  const read = readRegularSync(from, basename(from), MOST_BYTES);
  if (read.ok) writeFileSync(to, read.bytes);
  return read.ok || read.missing === true ? undefined : read.problem;
}

/** Writes the view of `from` into the empty directory `into`; its objects are read at `objects`. */
export function writeGitView(
  from: CheckedOut,
  workspace: string,
  into: string,
  objects: string,
): Outcome<undefined> {
  const { gitDir, commonDir, commit, ref } = from;
  const own = relative(commonDir, gitDir);
  if (own !== "" && !LINKED.test(own))
    return refuse(
      "stale-revision",
      "the workspace's git directory is not one its repository made",
    );
  const branch = ref !== undefined && BRANCH.test(ref) ? ref : undefined;
  const head = branch === undefined ? `${commit}\n` : `ref: ${branch}\n`;
  for (const dir of ["objects/info", "refs/heads", "info"])
    mkdirSync(join(into, dir), { recursive: true });
  writeFileSync(join(into, "objects/info/alternates"), `${objects}\n`);
  const conversions = [...(from.conversionConfig ?? [])]
    .map(
      ([key, value]) => `	${key.slice("core.".length)} = ${value}
`,
    )
    .join("");
  writeFileSync(join(into, "config"), CONFIG + conversions);
  writeFileSync(join(into, "HEAD"), head);
  if (branch !== undefined) {
    mkdirSync(dirname(join(into, branch)), { recursive: true });
    writeFileSync(join(into, branch), `${commit}\n`);
  }
  const ownInto = join(into, own);
  if (own !== "") {
    mkdirSync(ownInto, { recursive: true });
    writeFileSync(join(ownInto, "HEAD"), head);
    writeFileSync(join(ownInto, "commondir"), "../..\n");
    writeFileSync(join(ownInto, "gitdir"), `${join(workspace, ".git")}\n`);
  }
  const problem =
    copyProblem(join(commonDir, "info/exclude"), join(into, "info/exclude")) ??
    copyProblem(join(commonDir, "shallow"), join(into, "shallow")) ??
    copyProblem(join(gitDir, "index"), join(ownInto, "index"));
  return problem === undefined
    ? ok(undefined)
    : refuse("stale-revision", `the workspace's repository: ${problem}`);
}
