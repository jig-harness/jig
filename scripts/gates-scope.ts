// Scope: which generated-file checks a change owes, decided from the base
// revision. The gate runner (scripts/gates.ts) does not run this file from
// its own checkout: scripts/gates-scope-base.ts copies this file and what it
// imports out of the base revision's objects and runs that copy, so a change
// to the routing cannot decide its own routing.
//
// The model (scripts/scope-inputs.ts holds a check's inputs):
//   * The change is one set, computed once: every path the working tree
//     (staged, unstaged and untracked files `.gitignore` does not ignore,
//     and empty untracked directories) holds differently from the base
//     commit. A rename is a deletion and an addition, and both paths count.
//   * A check runs when a changed path is one of its inputs, when an added or
//     deleted path changes the names of a directory it lists, when its inputs
//     cannot be bounded, or when it is listed in `ALWAYS_RUN`.
//   * Everything runs (no scope) when: the change is empty, a merge or
//     another multi-commit operation is in progress, a changed path is or
//     was a symlink or a submodule, the change touches the catalog, a global
//     input or the routing itself (`ROUTING_ENTRIES` and what they import),
//     a changed tracked path is one `.gitignore` ignores, git's diff may hide
//     a change (`hiddenChange`), or anything here cannot be read.
//
// What it rests on: the base revision passes every generated-file check
// (every push to main runs them all, and CI scopes only against a base
// whose push run passed), and on the base
// every check reads only its inputs, which the read audit
// (scripts/trace-reads.ts) holds on every check CI runs.
//
// Output: one JSON line, `{"full":true,"reason":...}` or
// `{"full":false,"base":...,"run":[...],"skip":[...]}`, `run` and `skip`
// naming checks by their command.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { cli } from "../lib/cli.ts";
import { load as loadYaml } from "../lib/vendor/js-yaml.mjs";
import { parseInventory } from "../modules/M2-generated-artifact-freshness/reference/inventory/run-generated-checks.ts";
import {
  byCheck,
  type CheckInputs,
  checkInputs,
  emptyDirectories,
  git,
  importClosure,
  isGlobalInput,
  isInput,
  type Kind,
  revisionTree,
  type Tree,
  TreeError,
  untrackedFiles,
  workingTree,
} from "./scope-inputs.ts";

/** The change-area catalog, which declares every generated file. */
export const CATALOG = ".config/change-areas.yaml";

/**
 * The code that admits, scopes, runs and audits the generated-file checks.
 * A change to any file they import runs every check.
 */
export const ROUTING_ENTRIES: readonly string[] = [
  "scripts/gates.ts",
  "scripts/gates-scope.ts",
  "scripts/gates-scope-base.ts",
  "scripts/check-generated-files.ts",
];

/**
 * Checks that run on every change, each with the reason its inputs cannot be
 * bounded by files: they read git's revision state (a ref's or the merge
 * base's tree, the change notes a branch adds), or start a program that
 * reads through io_uring, which the read audit cannot see.
 */
export const ALWAYS_RUN: Readonly<Record<string, string>> = {
  "bun tools/hub/migrations.ts --check":
    "compares the migrations with origin/main's, read through git",
  "bun tools/formal/check-formal.ts --check":
    "runs Lake, which reads through io_uring",
  "bun tools/design/verify-hub-freeze.ts --check":
    "reads the contract input set at the merge base through git",
  "bun tools/protocol/generate.ts --check":
    "reads the stable chapters at the merge base and the branch's change notes through git",
  "bun design/prototypes/relay-website/builder/build-catalog.mjs --check":
    "reads the manual at a pinned release through git",
};

export type Plan =
  | { full: true; reason: string }
  | { full: false; base: string; run: string[]; skip: string[] };

/** A change the scope does not follow, so every check runs. */
class Unfollowed extends Error {}

/** What the working tree holds differently from the base. */
export interface ChangeSet {
  /** Every changed path, added, modified or deleted. */
  paths: string[];
  added: string[];
  deleted: string[];
  /** The changed paths git tracks on one side (all but untracked ones). */
  tracked: string[];
}

/**
 * The change from `base` to the working tree at `root`: tracked changes,
 * staged or not, untracked files and empty untracked directories. Throws
 * when a path changed kind or is unmerged, which the model does not follow.
 */
export function changeSet(root: string, base: string): ChangeSet {
  const added: string[] = [];
  const deleted: string[] = [];
  const modified: string[] = [];
  const fields = git(root, [
    "diff",
    "--name-status",
    "--no-renames",
    "-z",
    base,
  ])
    .split("\0")
    .filter(Boolean);
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const status = fields[i] as string;
    const path = fields[i + 1] as string;
    if (status === "A") added.push(path);
    else if (status === "D") deleted.push(path);
    else if (status === "M") modified.push(path);
    else
      throw new Unfollowed(
        `${path} changed as ${status} (a kind change or a conflict)`,
      );
  }
  const tracked = [...added, ...modified, ...deleted];
  added.push(...untrackedFiles(root), ...emptyDirectories(root));
  return {
    paths: [...added, ...modified, ...deleted],
    added,
    deleted,
    tracked,
  };
}

const HIDING_TAG = /^[a-zS] /;

/**
 * Why git's diff may not show every change in the working tree at `root`,
 * or undefined: a file marked assume-unchanged or skip-worktree, ignored
 * file modes, or a tracked file git reports unchanged whose bytes on
 * disk are not the base's blob (git compares it after converting its line
 * endings, or another filter, so the bytes a check reads changed unseen).
 */
export function hiddenChange(
  root: string,
  base: string,
  change: ChangeSet,
): string | undefined {
  for (const record of git(root, ["ls-files", "-v", "-z"]).split("\0"))
    if (HIDING_TAG.test(record))
      return `${record.slice(2)} is marked assume-unchanged or skip-worktree, so git hides its changes`;
  const fileMode = Bun.spawnSync(
    ["git", "-C", root, "config", "--type=bool", "core.fileMode"],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (fileMode.stdout.toString().trim() === "false")
    return "core.fileMode is false, so git hides mode changes";
  const changed = new Set(change.paths);
  const listing = git(root, ["ls-tree", "-r", "-l", "-z", "--full-tree", base]);
  for (const record of listing.split("\0")) {
    const match = BLOB.exec(record);
    if (!match || changed.has(match[3] as string)) continue;
    const path = match[3] as string;
    if (
      rawBlobId(join(root, path), match[1] as string, Number(match[2])) !==
      match[1]
    )
      return `${path} differs from the base in bytes git's diff does not show (line endings or a filter)`;
  }
  return undefined;
}

const BLOB = /^100[67][0-9]{2} blob ([0-9a-f]+) +([0-9]+)\t(.*)$/s;

/**
 * The id git would give the bytes on disk at `path` with no filter applied,
 * in the hash `like` (a base blob's id) uses, or undefined when the file is
 * gone or its size is not `size`. A file the base holds and git's diff does
 * not report missing means the tree changed while it was read, which the
 * caller counts as hidden. Comparing ids, not sizes alone, catches a change
 * of equal length that a clean filter normalizes away.
 */
function rawBlobId(
  path: string,
  like: string,
  size: number,
): string | undefined {
  if (lstatSync(path, { throwIfNoEntry: false })?.size !== size)
    return undefined;
  const algorithm = like.length === 64 ? "sha256" : "sha1";
  return createHash(algorithm)
    .update(`blob ${size}\0`)
    .update(readFileSync(path))
    .digest("hex");
}

/**
 * The tracked changed paths the repository's `.gitignore` files match: a
 * force-added file, whose readers the read audit lets through as ignored.
 */
function ignoredTracked(root: string, paths: string[]): string | undefined {
  if (!paths.length) return undefined;
  const child = Bun.spawnSync(
    [
      "git",
      "-C",
      root,
      "-c",
      "core.excludesFile=",
      "check-ignore",
      "--no-index",
      "-z",
      "--stdin",
    ],
    {
      stdin: Buffer.from(`${paths.join("\0")}\0`),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (child.exitCode === 1) return undefined;
  if (child.exitCode !== 0)
    throw new TreeError(
      `git check-ignore exited ${child.exitCode}: ${child.stderr.toString().trim()}`,
    );
  return child.stdout.toString().split("\0")[0];
}

/**
 * The directories whose names an added or deleted path changes, each with
 * the name it gains or loses: the topmost part of the path one side lacks.
 */
export function listingChanges(
  change: ChangeSet,
  before: Tree,
  after: Tree,
): { dir: string; child: string }[] {
  const out: { dir: string; child: string }[] = [];
  const walk = (path: string, lacks: Tree) => {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      if (lacks.kind(prefix) === undefined) {
        const dir = posix.dirname(prefix);
        out.push({ dir: dir === "." ? "" : dir, child: prefix });
        return;
      }
    }
  };
  for (const path of change.added) walk(path, before);
  for (const path of change.deleted) walk(path, after);
  return out;
}

const SIMPLE: ReadonlySet<Kind | undefined> = new Set(["file", undefined]);

/** Why the change is outside what the scope follows, or undefined. */
function unfollowed(
  change: ChangeSet,
  before: Tree,
  after: Tree,
): string | undefined {
  for (const path of change.paths) {
    if (!SIMPLE.has(before.kind(path)) || !SIMPLE.has(after.kind(path)))
      return `${path} is or was a symlink, a directory or a submodule`;
  }
  return undefined;
}

/** The operation in progress that leaves the tree between commits, if any. */
function operationInProgress(root: string): string | undefined {
  for (const head of [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "REBASE_HEAD",
  ]) {
    const found = Bun.spawnSync(
      ["git", "-C", root, "rev-parse", "-q", "--verify", `${head}^{commit}`],
      // Its answer is the exit status; what it prints is not read.
      { stdout: "pipe", stderr: "pipe" },
    );
    if (found.exitCode === 0) return head;
  }
  return undefined;
}

/**
 * The plan for the working tree at `root` against `base`, a commit. A change
 * it does not follow, or anything it cannot read, plans every check.
 */
export function plan(root: string, base: string): Plan {
  try {
    return scopedPlan(root, base);
  } catch (error) {
    return {
      full: true,
      reason: `${error instanceof Unfollowed ? "" : "the scope could not be decided: "}${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Why the change runs every check, or undefined when it can be scoped. */
function everyCheck(
  root: string,
  change: ChangeSet,
  before: Tree,
  after: Tree,
): string | undefined {
  if (!change.paths.length) return "nothing changed from the base";
  const odd = unfollowed(change, before, after);
  if (odd) return odd;
  const ignored = ignoredTracked(root, change.tracked);
  if (ignored)
    return `${ignored} is tracked but ignored, and the read audit lets readers of ignored paths through`;
  const routing = new Set([CATALOG, ...importClosure(before, ROUTING_ENTRIES)]);
  const decides = change.paths.find((path) => routing.has(path));
  if (decides) return `${decides} decides the routing`;
  const global = change.paths.find((path) => isGlobalInput(path));
  if (global) return `${global} is a global input`;
  return undefined;
}

/** Whether the change touches what `inputs` covers. */
function touches(
  inputs: CheckInputs,
  change: ChangeSet,
  listings: { dir: string; child: string }[],
): boolean {
  return (
    inputs.unbounded !== undefined ||
    change.paths.some((path) => isInput(inputs, path)) ||
    listings.some(
      ({ dir, child }) => inputs.listed.has(dir) || isInput(inputs, child),
    )
  );
}

function scopedPlan(root: string, base: string): Plan {
  const operation = operationInProgress(root);
  if (operation) return { full: true, reason: `${operation} is in progress` };
  const before = revisionTree(root, base);
  const after = workingTree(root);
  const change = changeSet(root, base);
  const reason =
    everyCheck(root, change, before, after) ?? hiddenChange(root, base, change);
  if (reason) return { full: true, reason };
  const entries = parseInventory(loadYaml(before.read(CATALOG)));
  const listings = listingChanges(change, before, after);
  const run: string[] = [];
  const skip: string[] = [];
  for (const [check, group] of byCheck(entries)) {
    const owed =
      check in ALWAYS_RUN ||
      touches(checkInputs(before, group), change, listings);
    (owed ? run : skip).push(check);
  }
  return { full: false, base, run, skip };
}

function parseArgs(args: string[]): { root: string; base: string } {
  const value = (flag: string) => {
    const i = args.indexOf(flag);
    const found = i < 0 ? undefined : args[i + 1];
    if (found === undefined)
      throw new Unfollowed(
        "usage: gates-scope.ts --root <dir> --base <commit>",
      );
    return found;
  };
  return { root: value("--root"), base: value("--base") };
}

if (import.meta.main)
  cli(() => {
    const { root, base } = parseArgs(process.argv.slice(2));
    console.log(JSON.stringify(plan(root, base)));
    return 0;
  });
