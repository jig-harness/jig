#!/usr/bin/env bun
/**
 * Merge a pull request's base into its branch, the first step of bringing a
 * branch up to date (drive-pr's conflict-resolve round included).
 *
 * Usage: bun start-merge.ts --base <branch> [--remote <remote>] [--pr <number>] [--json]
 *   Run from inside the repository, on the pull request's branch, after
 *   fetching `<remote>/<base>`. `--remote` defaults to the repository's
 *   configured remote; `--pr` to `$DRIVE_PR_TARGET`, then to the pull
 *   request of the checked-out branch.
 *
 * When the pull request was stacked on another branch that has since landed
 * on `<base>` by squash or rebase (`lib/earlier-base.ts`), the merge takes
 * the point where this branch left that earlier base as its merge base, so
 * the earlier base's own changes, present on both sides under different
 * commits, cannot conflict. The prepared merge message says so and carries
 * the base as a `Merge-base:` line, which `conflict-map.ts` reads and the
 * merge commit keeps. Otherwise it runs git's own merge, as
 * `git merge <remote>/<base>` would. Either way conflicts are written with a
 * base section (`merge.conflictStyle=zdiff3`). A forge that cannot be read
 * leaves git's own merge, and the report says why — inside a guarded drive
 * pass, however, that answer also refuses the merge: this script's merge is
 * the pass guard's exempt entry point, so it runs only for a pull request's
 * forge-verified base branch, never a caller-chosen one.
 *
 * Exit codes: 0 merged and committed; 9 stopped on conflicts, the merge left
 * open for resolution; 3 refused before touching anything (an operation
 * already open, staged changes, local changes git would overwrite, or a
 * guarded pass whose `--base` the forge does not confirm as the pull
 * request's base); 1 a step failed (the report names it); 2 usage, or not
 * inside a git work tree. `--json` prints the report on stdout; the prose
 * goes to stderr either way.
 */
import { formatJson } from "../../../shared/json-out.ts";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { fail, runMain } from "../../../shared/cli.ts";
import { readRemoteName } from "../../../shared/consumer.ts";
import { PASS_GUARD_ENV } from "../../../shared/drive-pass-guard.ts";
import { realBinaryForAuthorizedCall } from "../../../shared/drive-pass-shim.ts";
import { isRecord, isString, valueAt } from "../../../shared/guards.ts";
import { resolvePr } from "../../drive-pr/scripts/lib/proc.ts";
import {
  askForge,
  type AskForge,
  type Landing,
  mergeBaseAfter,
  readLanding,
} from "./lib/earlier-base.ts";
import { MERGE_BASE_RECORD } from "./lib/operation.ts";
import { gitPath, gitRaw, resolveCommit, topLevel } from "./lib/git.ts";

export const START_MERGE_SCHEMA = "start-merge/v1";

export interface StartMergeInput {
  root: string;
  remote: string;
  base: string;
  /** The pull request, or null when none is known. */
  pr: number | null;
  ask: AskForge;
}

export interface StartMergeReport {
  schema: typeof START_MERGE_SCHEMA;
  outcome: "merged" | "conflicts" | "refused" | "failed";
  /** `earlier-base` when the merge base was where this branch left its earlier base. */
  mode: "git" | "earlier-base";
  head: string | null;
  theirs: string | null;
  /** The merge base the merge used; null for git's own. */
  mergeBase: string | null;
  earlierBase: Landing | null;
  /** Why the earlier base did not set the merge base, when it did not. */
  detection: string | null;
  /** The unmerged paths a conflicted merge left. */
  conflicts: string[];
  reason: string;
}

const OPEN_OPERATIONS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
];

const EXIT: Record<StartMergeReport["outcome"], number> = {
  merged: 0,
  conflicts: 9,
  refused: 3,
  failed: 1,
};

function report(
  fields: Partial<StartMergeReport> &
    Pick<StartMergeReport, "outcome" | "reason">,
): StartMergeReport {
  return {
    schema: START_MERGE_SCHEMA,
    mode: "git",
    head: null,
    theirs: null,
    mergeBase: null,
    earlierBase: null,
    detection: null,
    conflicts: [],
    ...fields,
  };
}

function unmerged(root: string): string[] {
  const r = gitRaw(root, ["diff", "--name-only", "--diff-filter=U", "-z"]);
  return r.code === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

/** The change in the index and working tree against HEAD, untracked files named; null when unreadable. */
function workingChange(root: string): string | null {
  const tracked = gitRaw(root, ["diff", "--binary", "HEAD"]);
  const untracked = gitRaw(root, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
  ]);
  return tracked.code === 0 && untracked.code === 0
    ? `${tracked.stdout}\0${untracked.stdout}`
    : null;
}

function openOperation(root: string): string | null {
  return (
    OPEN_OPERATIONS.find((name) => existsSync(gitPath(root, name))) ?? null
  );
}

/** Which merge base to use: the earlier base's, or why git's own. */
async function chooseBase(
  input: StartMergeInput,
  head: string,
  theirs: string,
): Promise<
  | { base: string; landing: Landing }
  | { base: null; landing: Landing | null; detection: string }
> {
  if (input.pr === null)
    return {
      base: null,
      landing: null,
      detection:
        "no pull request was named, and none could be read for this branch",
    };
  const landing = await readLanding(input.ask, input.pr, input.base);
  if (!landing.ok)
    return {
      base: null,
      landing: null,
      detection: `the forge could not say what #${input.pr} was based on: ${landing.failure.reason}`,
    };
  if (landing.value === null)
    return {
      base: null,
      landing: null,
      detection: `#${input.pr} was not retargeted onto ${input.base} from a branch that has merged there`,
    };
  const base = await mergeBaseAfter(
    input.root,
    input.remote,
    head,
    theirs,
    landing.value,
  );
  return base.ok
    ? { base: base.value, landing: landing.value }
    : { base: null, landing: landing.value, detection: base.failure.reason };
}

/** The message git would prepare, with the earlier base and the merge base recorded. */
function preparedMessage(
  root: string,
  ref: string,
  base: string,
  landing: Landing,
  mergeBase: string,
): string {
  const branch = gitRaw(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const into = branch.code === 0 ? ` into ${branch.stdout.trim()}` : "";
  return [
    `Merge remote-tracking branch '${ref}'${into}`,
    "",
    `The earlier base ${landing.ref} landed on ${base} as ${landing.landed.slice(0, 12)} (#${landing.pr}), so this merge compared this branch's own changes since it left ${landing.ref} with ${base}'s.`,
    "",
    `Merge-base: ${mergeBase}`,
    "",
  ].join("\n");
}

/** Longest a merge or its commit may run, as the documented command deadline. */
const MERGE_TIMEOUT_MS = 3600 * 1000;

/**
 * The real git binary this script's own merge invokes by absolute path inside
 * a guarded drive pass: that one call bypasses the pass-guard `PATH` shims
 * while its hooks (and what they launch) keep resolving `git` through them.
 * Falls back to plain `git`, as a person's unguarded session uses it.
 */
function authorizedMergeProgram(): string {
  return realBinaryForAuthorizedCall("git", process.env) ?? "git";
}

/**
 * Why the guarded-pass exemption this script's merge carries is refused, or
 * null when it may run. The pass guard refuses a pass's direct merges; this
 * script's own merge is exempt, so the exemption must be bound to a pull
 * request's verified base: a caller-chosen `--base` (and a forge that cannot
 * say which base the pull request targets) is refused rather than merged
 * through the exempt path. Outside a guarded pass nothing changes: a person
 * runs this script directly, and their merges were never refused.
 */
async function refusedAuthorizedBase(
  input: StartMergeInput,
): Promise<string | null> {
  if (process.env[PASS_GUARD_ENV] !== "1") return null;
  if (input.pr === null)
    return "no pull request was named, and none could be read for this branch, so its base branch cannot be verified";
  const answer = await input.ask("retarget", { number: input.pr });
  if (!answer.ok)
    return `the forge could not verify #${input.pr}'s base branch (${answer.failure.reason}), so the merge is refused rather than run unverified`;
  const shape = valueAt(answer.value, "data", "repository", "pullRequest");
  if (!isRecord(shape))
    return `the forge's answer names no pull request #${input.pr}, so its base branch cannot be verified`;
  const baseRefName = shape.baseRefName;
  if (!isString(baseRefName) || baseRefName === "")
    return `the forge's answer for #${input.pr} names no base branch, so the merge is refused rather than run unverified`;
  if (baseRefName !== input.base)
    return `--base ${input.base} is not #${input.pr}'s base branch (${baseRefName}); this script merges only the pull request's verified base`;
  return null;
}

/** Run git's own merge of `ref`. */
function gitMerge(
  root: string,
  ref: string,
  head: string,
  theirs: string,
  detection: string,
  landing: Landing | null,
): StartMergeReport {
  const r = gitRaw(
    root,
    ["-c", "merge.conflictStyle=zdiff3", "merge", "--no-edit", ref],
    undefined,
    { ...process.env, GIT_MERGE_AUTOEDIT: "no" },
    MERGE_TIMEOUT_MS,
    authorizedMergeProgram(),
  );
  const fields = { head, theirs, detection, earlierBase: landing };
  if (r.timedOut)
    return report({
      ...fields,
      outcome: "failed",
      reason: `git merge timed out and was stopped; the tree may hold part of the merge, so check git status and restore it with git merge --abort or git reset --merge: ${r.stderr}`,
    });
  if (r.code === 0)
    return report({ ...fields, outcome: "merged", reason: `merged ${ref}` });
  const conflicts = unmerged(root);
  if (conflicts.length > 0)
    return report({
      ...fields,
      outcome: "conflicts",
      conflicts,
      reason: `the merge of ${ref} stopped on conflicts`,
    });
  const said = `${r.stderr}${r.stdout}`.trim();
  return openOperation(root) === null
    ? report({
        ...fields,
        outcome: "refused",
        reason: `git merge refused (exit ${r.code}): ${said}`,
      })
    : report({
        ...fields,
        outcome: "failed",
        reason: `git merge exited ${r.code} with the merge open and no conflict: ${said}`,
      });
}

/** Merge `theirs` into HEAD with `mergeBase`, leaving git's own merge state behind. */
function mergeWithBase(
  root: string,
  ref: string,
  base: string,
  head: string,
  theirs: string,
  mergeBase: string,
  landing: Landing,
): StartMergeReport {
  const fields = {
    mode: "earlier-base" as const,
    head,
    theirs,
    mergeBase,
    earlierBase: landing,
  };
  if (gitRaw(root, ["diff", "--cached", "--quiet"]).code !== 0)
    return report({
      ...fields,
      outcome: "refused",
      reason: "the index holds staged changes; commit or unstage them first",
    });
  const before = workingChange(root);
  const r = gitRaw(
    root,
    [
      "-c",
      "merge.conflictStyle=zdiff3",
      "merge-recursive",
      mergeBase,
      "--",
      "HEAD",
      theirs,
    ],
    undefined,
    { ...process.env, [`GITHEAD_${theirs}`]: ref },
    MERGE_TIMEOUT_MS,
  );
  if (r.timedOut)
    return report({
      ...fields,
      outcome: "failed",
      reason: `git merge-recursive timed out and was stopped, and the tree may hold part of the merge; restore it with git reset --merge: ${r.stderr}`,
    });
  if (r.code !== 0 && r.code !== 1) {
    const said = `${r.stderr}${r.stdout}`.trim();
    // git refuses before writing anything when local changes stand in the
    // way; anything else that stops it may have written part of the merge.
    return before !== null && workingChange(root) === before
      ? report({
          ...fields,
          outcome: "refused",
          reason: `git merge-recursive refused (exit ${r.code}): ${said}`,
        })
      : report({
          ...fields,
          outcome: "failed",
          reason: `git merge-recursive exited ${r.code}, and the tree may hold part of the merge; restore it with git reset --merge: ${said}`,
        });
  }
  // What `git merge` itself leaves: the merged commit, the message, the
  // previous HEAD. `git commit` concludes it and `git merge --abort` ends it.
  gitRaw(root, ["update-ref", "ORIG_HEAD", head]);
  writeFileSync(gitPath(root, "MERGE_HEAD"), `${theirs}\n`);
  writeFileSync(gitPath(root, "MERGE_MODE"), "");
  writeFileSync(
    gitPath(root, "MERGE_MSG"),
    preparedMessage(root, ref, base, landing, mergeBase),
  );
  writeFileSync(
    gitPath(root, MERGE_BASE_RECORD),
    `${mergeBase} ${theirs} ${head}\n`,
  );
  const conflicts = unmerged(root);
  if (r.code === 1 || conflicts.length > 0)
    return report({
      ...fields,
      outcome: "conflicts",
      conflicts,
      reason: `the merge of ${ref} stopped on conflicts in this branch's own changes`,
    });
  const commit = gitRaw(
    root,
    ["commit", "--quiet", "--no-edit"],
    undefined,
    { ...process.env, GIT_MERGE_AUTOEDIT: "no" },
    MERGE_TIMEOUT_MS,
  );
  if (commit.code === 0)
    rmSync(gitPath(root, MERGE_BASE_RECORD), { force: true });
  return commit.code === 0
    ? report({ ...fields, outcome: "merged", reason: `merged ${ref}` })
    : report({
        ...fields,
        outcome: "failed",
        reason: `the merge applied cleanly but git commit exited ${commit.code}, so the merge is still open: conclude it with git commit, or end it with git merge --abort. ${`${commit.stderr}${commit.stdout}`.trim()}`,
      });
}

/** Merge `<remote>/<base>` into the checked-out branch, choosing the merge base. */
export async function startMerge(
  input: StartMergeInput,
): Promise<StartMergeReport> {
  const { root, remote, base } = input;
  const refusal = await refusedAuthorizedBase(input);
  if (refusal !== null) return report({ outcome: "refused", reason: refusal });
  const ref = `${remote}/${base}`;
  const open = openOperation(root);
  if (open !== null)
    return report({
      outcome: "refused",
      reason: `a git operation is already open (${open}); finish or abort it first`,
    });
  const head = resolveCommit(root, "HEAD");
  const theirs = resolveCommit(root, `refs/remotes/${ref}`);
  if (head === null || theirs === null)
    return report({
      outcome: "failed",
      head,
      theirs,
      reason:
        head === null
          ? "HEAD does not name a commit"
          : `${ref} does not name a commit; fetch it first`,
    });
  const chosen = await chooseBase(input, head, theirs);
  return chosen.base === null
    ? gitMerge(root, ref, head, theirs, chosen.detection, chosen.landing)
    : mergeWithBase(root, ref, base, head, theirs, chosen.base, chosen.landing);
}

function parseArgs(argv: string[]): {
  base: string;
  remote: string | null;
  pr: string | null;
  json: boolean;
} {
  let base = "";
  let remote: string | null = null;
  let pr: string | null = null;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next === "")
        fail(2, `start-merge: ${arg} needs a value`);
      return next;
    };
    if (arg === "--json") json = true;
    else if (arg === "--base") base = value();
    else if (arg === "--remote") remote = value();
    else if (arg === "--pr") pr = value().replace(/^#/, "");
    else fail(2, `start-merge: unknown argument ${arg}`);
  }
  if (base === "") fail(2, "start-merge: --base <branch> is required");
  if (pr !== null && !/^[1-9]\d*$/.test(pr))
    fail(2, `start-merge: --pr takes a pull request number, not ${pr}`);
  return { base, remote, pr, json };
}

function describe(r: StartMergeReport): string[] {
  const lines = [`start-merge: ${r.outcome}: ${r.reason}`];
  if (
    r.mode === "earlier-base" &&
    r.earlierBase !== null &&
    r.mergeBase !== null
  )
    lines.push(
      `  merge base: ${r.mergeBase.slice(0, 12)}, where this branch left ${r.earlierBase.ref} (landed by #${r.earlierBase.pr} as ${r.earlierBase.landed.slice(0, 12)})`,
    );
  else if (r.detection !== null)
    lines.push(`  merge base: git's own (${r.detection})`);
  for (const path of r.conflicts) lines.push(`  conflict: ${path}`);
  return lines;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const root = topLevel();
  if (root === null) fail(2, "start-merge: not inside a git work tree.");
  let remote = args.remote;
  if (remote === null) {
    const configured = readRemoteName(root);
    if ("error" in configured) fail(2, `start-merge: ${configured.error}`);
    remote = configured.remote;
  }
  const named = args.pr ?? process.env.DRIVE_PR_TARGET ?? "";
  const pr = await resolvePr(named, root);
  const result = await startMerge({
    root,
    remote,
    base: args.base,
    pr: /^[1-9]\d*$/.test(pr) ? Number(pr) : null,
    ask: askForge(root),
  });
  for (const line of describe(result)) console.error(line);
  if (args.json) console.log(formatJson(result));
  return EXIT[result.outcome];
}

if (import.meta.main) runMain("start-merge", main);
