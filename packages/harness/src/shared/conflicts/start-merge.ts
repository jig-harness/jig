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
 * on `<base>` by squash or rebase (`./earlier-base.ts`), the merge takes
 * the point where this branch left that earlier base as its merge base, so
 * the earlier base's own changes, present on both sides under different
 * commits, cannot conflict. The prepared merge message says so and carries
 * the base as a `Merge-base:` line, which `conflict-map.ts` reads and the
 * merge commit keeps. Otherwise it runs git's own merge, as
 * `git merge <remote>/<base>` would. Either way conflicts are written with a
 * base section (`merge.conflictStyle=zdiff3`). A forge that cannot be read
 * leaves git's own merge, and the report says why — inside a guarded drive
 * pass, however, that answer also refuses the merge: this script's merge is
 * the pass guard's exempt entry point, so it runs only for the driven pull
 * request's forge-verified base — the pull request and worktree the
 * pass-guard installation recorded, the repository's configured remote,
 * and the base branch and commit the forge names, with the verified commit
 * itself (never its name) carried through to `git merge` — never a
 * caller-chosen or environment-spelled substitute for any of them.
 *
 * Exit codes: 0 merged and committed; 9 stopped on conflicts, the merge left
 * open for resolution; 3 refused before touching anything (an operation
 * already open, staged changes, local changes git would overwrite, or a
 * guarded pass whose pull request, remote or `--base` the forge does not
 * confirm as the driven pull request's verified base); 1 a step failed (the report names it); 2 usage, or not
 * inside a git work tree. `--json` prints the report on stdout; the prose
 * goes to stderr either way.
 */
import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fail } from "../../../../../plugin/shared/cli.ts";
import { readRemoteName } from "../../../../../plugin/shared/consumer.ts";
import { PASS_GUARD_ENV } from "../../../../../plugin/shared/drive-pass-guard.ts";
import {
  PASS_GUARD_SHIM_DIR_ENV,
  readPassGuardShimConfig,
  realBinaryForAuthorizedCall,
} from "../drive-pass-shim.ts";
import {
  isRecord,
  isString,
  valueAt,
} from "../../../../../plugin/shared/guards.ts";
import { resolvePr } from "../../../../../plugin/shared/drive/proc.ts";
import {
  askForge,
  type AskForge,
  type Landing,
  mergeBaseAfter,
  readLanding,
} from "./earlier-base.ts";
import { MERGE_BASE_RECORD } from "./operation.ts";
import {
  boundGitEnv,
  gitPath,
  gitRaw,
  resolveCommit,
  topLevel,
} from "./git.ts";

const START_MERGE_SCHEMA = "start-merge/v1";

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

/** The common git directory of the repository at `root`, or null when git cannot tell. */
function commonGitDir(root: string): string | null {
  const r = gitRaw(root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (r.code !== 0) return null;
  const said = r.stdout.trim();
  if (said === "") return null;
  try {
    return realpathSync(said);
  } catch {
    return resolve(said);
  }
}

/** Whether two repository directories name the same one, however each was written. */
function sameDirectory(left: string, right: string): boolean {
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  const a = real(left);
  const b = real(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

/**
 * Why the exempt merge cannot be bound to the identity the driver drives:
 * the pull request the pass drives, its worktree and its common git
 * directory come from the recorded pass-guard configuration, the merge must
 * run in that worktree, on `--pr` naming that pull request, in the
 * repository whose configured remote the forge resolves the pull request
 * in, and that worktree's own common git directory must be the recorded
 * one — read through the bound environment, so a leaked `GIT_DIR` cannot
 * make the comparison pass while the merge reads another repository. An
 * unreadable or incomplete recorded identity is a refusal, never a weaker
 * check. Null when every binding holds.
 *
 * The record belongs to the driver's installation, so it bounds what the
 * pass's *environment* can substitute (`$DRIVE_PR_*` included). A pass
 * that rewrites the record's own file instead is the same operating-system
 * user rewriting its own configuration, which nothing inside this process
 * can refuse — an accepted same-user bypass, not an enforced trust
 * boundary (the plugin's mechanism map lists it among the accepted
 * risks).
 */
function drivenIdentityRefusal(input: StartMergeInput): string | null {
  const shimDir = process.env[PASS_GUARD_SHIM_DIR_ENV] ?? "";
  const config = shimDir === "" ? null : readPassGuardShimConfig(shimDir);
  if (config === null) {
    return "this merge runs inside a guarded drive pass whose recorded pass-guard identity could not be read, so its bound identity cannot be verified — run it with the pass's installed shim directory intact";
  }
  const driven = config.drivenPr;
  if (driven === null)
    return "this merge runs inside a guarded drive pass with no driven pull request recorded to bind it to, so its base branch cannot be verified";
  if (input.pr === null || String(input.pr) !== driven)
    return `--pr ${input.pr ?? "none"} is not the pull request this pass drives (#${driven}); the exempt merge is bound to the driven pull request`;
  const drivenWorktree = config.drivenWorktree;
  if (drivenWorktree === null)
    return "the recorded pass-guard identity names no driven worktree, so the exempt merge cannot be bound to the driven worktree";
  if (!sameDirectory(drivenWorktree, input.root))
    return `this worktree (${input.root}) is not the driven one (${drivenWorktree}); the exempt merge is bound to the driven worktree`;
  const drivenCommonDir = config.drivenCommonDir;
  if (drivenCommonDir === null)
    return "the recorded pass-guard identity names no driven repository, so the exempt merge cannot be bound to its common git directory";
  const commonDirNow = commonGitDir(input.root);
  if (commonDirNow === null)
    return `this worktree's common git directory could not be read, so the exempt merge cannot be bound to the driven repository's (${drivenCommonDir})`;
  if (!sameDirectory(drivenCommonDir, commonDirNow))
    return `this worktree's common git directory (${commonDirNow}) is not the driven repository's (${drivenCommonDir}); the exempt merge is bound to the driven repository`;
  const configured = readRemoteName(input.root);
  if ("error" in configured)
    return `the repository's configured remote could not be read (${configured.error}), so the merge's remote cannot be bound to it`;
  const { remote } = configured;
  if (remote !== input.remote)
    return `--remote ${input.remote} is not the repository's configured remote (${remote}); the exempt merge is bound to the driven repository's own remote`;
  return null;
}

/**
 * The base branch's head as the forge names it: the live head of the
 * branch (`baseRef.target.oid`), which a fetch of the base reaches, or the
 * pull request's recorded base commit (`baseRefOid`) only when the forge
 * answers with an explicit null base ref (a base branch it no longer has).
 * The recorded commit stays behind the branch whenever other pull requests
 * merge into the base before this one's head moves, so it is never
 * preferred over the live one. An answer that omits `baseRef` is a partial
 * answer, not the forge saying it has no base ref: it is refused rather
 * than read as null, so a truncated response cannot verify a stale recorded
 * commit. Null when the answer names neither, or names a base ref without a
 * usable head.
 */
function forgeBaseHead(shape: Record<string, unknown>): string | null {
  if (shape.baseRef === null) {
    const recorded = shape.baseRefOid;
    return isString(recorded) && recorded !== "" ? recorded : null;
  }
  const live = valueAt(shape, "baseRef", "target", "oid");
  return isString(live) && live !== "" ? live : null;
}

/**
 * Why the forge does not confirm the bound merge's base — and the very
 * commit the forge names, so the merge can carry the verified object id
 * through to `git merge` instead of a name git resolves again: it must
 * name the pull request's base branch and the base branch's head commit,
 * and the local remote-tracking ref must carry that very commit, so a
 * fetched base the pull request no longer has cannot be merged through the
 * exempt path. Null refusal when the base is verified; the object id is
 * null whenever the verification did not run (an unguarded session) or
 * could not establish one.
 */
async function verifiedBaseRefusal(
  input: StartMergeInput,
): Promise<{ refusal: string | null; verified: string | null }> {
  const pr = input.pr as number;
  const answer = await input.ask("retarget", { number: pr });
  if (!answer.ok)
    return {
      refusal: `the forge could not verify #${pr}'s base branch (${answer.failure.reason}), so the merge is refused rather than run unverified`,
      verified: null,
    };
  const shape = valueAt(answer.value, "data", "repository", "pullRequest");
  if (!isRecord(shape))
    return {
      refusal: `the forge's answer names no pull request #${pr}, so its base branch cannot be verified`,
      verified: null,
    };
  const baseRefName = shape.baseRefName;
  if (!isString(baseRefName) || baseRefName === "")
    return {
      refusal: `the forge's answer for #${pr} names no base branch, so the merge is refused rather than run unverified`,
      verified: null,
    };
  if (baseRefName !== input.base)
    return {
      refusal: `--base ${input.base} is not #${pr}'s base branch (${baseRefName}); this script merges only the pull request's verified base`,
      verified: null,
    };
  const baseHead = forgeBaseHead(shape);
  if (baseHead === null)
    return {
      refusal: `the forge's answer for #${pr} names no base commit, so the merge is refused rather than run unverified`,
      verified: null,
    };
  const ref = `refs/remotes/${input.remote}/${input.base}`;
  const localBase = resolveCommit(input.root, ref);
  if (localBase === null)
    return {
      refusal: `${ref} does not name a commit; fetch the verified base first`,
      verified: null,
    };
  if (localBase !== baseHead)
    return {
      refusal: `${ref} is not #${pr}'s base branch head (${baseHead.slice(0, 12)}); fetch the verified base first`,
      verified: null,
    };
  return { refusal: null, verified: baseHead };
}

/**
 * Why the guarded-pass exemption this script's merge carries is refused —
 * and, when it is not, the forge-verified base commit the merge itself
 * carries, so `git merge` merges that object id rather than a name git
 * resolves again (a local branch named `<remote>/<base>` can shadow the
 * verified remote-tracking ref). The exemption must be bound to what the
 * driver recorded and the forge verified: the driven pull request and
 * worktree as the pass-guard installation recorded them, the repository's
 * configured remote, and the forge-confirmed base branch with the base
 * commit the forge names — a caller-chosen pull request, remote or
 * `--base`, and a local base ref that is not the pull request's actual
 * base head, are all refused rather than merged through the exempt path.
 *
 * The verification runs inside a guarded pass (`JIG_DRIVE_PASS_GUARD=1`) AND
 * while a pass-guard shim directory is active: unsetting only the guard
 * marker leaves the exempt absolute-path merge resolving the real git
 * binary, so the marker alone cannot be what gates it. Outside both — a
 * person's own session — nothing changes: their merges were never refused,
 * and the merge carries the object id the local remote-tracking ref
 * resolves to, the same commit `git merge <remote>/<base>` would reach
 * without a same-named local branch in the way.
 */
async function refusedAuthorizedBase(
  input: StartMergeInput,
): Promise<{ refusal: string | null; verified: string | null }> {
  const shimDir = process.env[PASS_GUARD_SHIM_DIR_ENV];
  const shimActive = typeof shimDir === "string" && shimDir !== "";
  if (process.env[PASS_GUARD_ENV] !== "1" && !shimActive) {
    return { refusal: null, verified: null };
  }
  const identity = drivenIdentityRefusal(input);
  if (identity !== null) return { refusal: identity, verified: null };
  return await verifiedBaseRefusal(input);
}

/** Run git's own merge of `mergeTarget`, the verified commit `ref` names. */
function gitMerge(
  root: string,
  ref: string,
  mergeTarget: string,
  head: string,
  theirs: string,
  detection: string,
  landing: Landing | null,
): StartMergeReport {
  const r = gitRaw(
    root,
    [
      "-c",
      "merge.conflictStyle=zdiff3",
      "merge",
      "--no-edit",
      // The merge carries the commit git is to merge, never its name: a
      // local branch named `<remote>/<base>` resolves ahead of the
      // remote-tracking ref, and a moved ref re-resolves at merge time.
      mergeTarget,
    ],
    undefined,
    boundGitEnv({ GIT_MERGE_AUTOEDIT: "no" }),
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
    return report({
      ...fields,
      outcome: "merged",
      reason: `merged ${ref} at ${mergeTarget.slice(0, 12)}`,
    });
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
    boundGitEnv({
      [`GITHEAD_${theirs}`]: ref,
    }),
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
    boundGitEnv({ GIT_MERGE_AUTOEDIT: "no" }),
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

/**
 * Run every read-only authorization and worktree-state check before any
 * branch mutation (`convertBeforeMerge` or `git merge`): callers that commit
 * pre-merge preparation call this first so a forge or pass-guard identity
 * refusal leaves the branch untouched.
 */
export async function preflightStartMerge(input: StartMergeInput): Promise<
  | { ok: false; report: StartMergeReport }
  | {
      ok: true;
      verified: string | null;
      head: string;
      theirs: string;
    }
> {
  const { root, remote, base } = input;
  const { refusal, verified } = await refusedAuthorizedBase(input);
  if (refusal !== null)
    return {
      ok: false,
      report: report({ outcome: "refused", reason: refusal }),
    };
  const ref = `${remote}/${base}`;
  const open = openOperation(root);
  if (open !== null)
    return {
      ok: false,
      report: report({
        outcome: "refused",
        reason: `a git operation is already open (${open}); finish or abort it first`,
      }),
    };
  const head = resolveCommit(root, "HEAD");
  const theirs = resolveCommit(root, `refs/remotes/${ref}`);
  if (head === null || theirs === null)
    return {
      ok: false,
      report: report({
        outcome: "failed",
        head,
        theirs,
        reason:
          head === null
            ? "HEAD does not name a commit"
            : `${ref} does not name a commit; fetch it first`,
      }),
    };
  if (verified !== null && verified !== theirs)
    return {
      ok: false,
      report: report({
        outcome: "refused",
        head,
        theirs,
        reason: `the verified base head moved under ${ref} since the forge named it; fetch the verified base and run again`,
      }),
    };
  return { ok: true, verified, head, theirs };
}

/** Merge the base, identifying failures from the read-only preflight for callers. */
export async function startMerge(
  input: StartMergeInput,
): Promise<{ phase: "preflight" | "merge"; report: StartMergeReport }> {
  const preflight = await preflightStartMerge(input);
  if (!preflight.ok) return { phase: "preflight", report: preflight.report };
  const { root, remote, base } = input;
  const { verified, head, theirs } = preflight;
  const ref = `${remote}/${base}`;
  // The merge carries the verified commit itself — never the name, which a
  // local branch named `<remote>/<base>` can shadow between verification
  // and use (verified inside a pass) or which the remote-tracking ref can
  // simply move past before git resolves it (unverified outside one).
  const mergeTarget = verified ?? theirs;
  const chosen = await chooseBase(input, head, mergeTarget);
  const result =
    chosen.base === null
      ? gitMerge(
          root,
          ref,
          mergeTarget,
          head,
          theirs,
          chosen.detection,
          chosen.landing,
        )
      : mergeWithBase(
          root,
          ref,
          base,
          head,
          theirs,
          chosen.base,
          chosen.landing,
        );
  return { phase: "merge", report: result };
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

export async function main(): Promise<number> {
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
  const { report: result } = await startMerge({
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
