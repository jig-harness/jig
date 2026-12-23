/**
 * Attach a pull request to the working tree a drive runs in.
 *
 * The drive pushes to exactly one branch, the pull request's head, by explicit
 * refspec from a resolved commit (`guarded-push.ts`). That is what lets any
 * working tree of the clone drive it: the tree checks the head branch out when
 * no other tree of the clone holds it, and checks out the head commit
 * **detached** when one does, since git allows one checkout per branch. A
 * second branch with a suffixed name is never created; it would push nowhere.
 *
 * A detached tree records which pull request it drives in its own git
 * directory (`shared/driven-tree.ts`), the record every reader uses; an
 * attach by name removes it. The drive state's `drivenBranch` keeps a copy
 * for the handoff file.
 *
 * It refuses, naming the state, when this tree has uncommitted changes or an
 * unfinished git operation; when the tree holding the branch has uncommitted
 * changes or commits the pull request's head does not have (its unpushed work
 * would be driven around); when a local commit would be orphaned by moving
 * this tree; when the tree is the clone's primary checkout on another branch
 * (`attach-pr.ts --place` creates a tree for the drive instead); when the
 * pull request comes from a fork, whose head the drive cannot push to; and
 * when the drive's remote is not the repository `gh` read the pull request
 * from. Under `jig run`, it also refuses until the drive begins when the pull
 * request's head, or the tree it would leave, is not the commit the run was
 * admitted at (`lib/admitted-head.ts`).
 *
 * Nothing moves without ownership. `drive.ts` attaches once it holds the
 * tree's driver lock and the pull request's; on its own the attach moves
 * nothing while a live driver holds this tree or the pull request (exit 11
 * from `attach-pr.ts`), and takes both driver locks itself, in the same
 * order, until it is done. It holds the tree's session-lease fence
 * (`lib/state/lease.ts`) across reading the tree, the checkout and the
 * tree's record, so an interactive session working this tree refuses it too.
 *
 * Every git and `gh` call is bounded; the fetch by `DRIVE_PR_FETCH_TIMEOUT`.
 */
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  commitProblem,
  pendingHead,
  recordAdmittedLaunch,
  treeProblem,
} from "./admitted-head.ts";
import { ignoreDriveContext } from "./context-ignore.ts";
import {
  type DrivenTree,
  detachedTreeRecord,
  readDrivenTree,
  removeDrivenTree,
  writeDrivenTree,
} from "../../../../../../plugin/shared/driven-tree.ts";
import {
  consumerRoot,
  remoteName,
} from "../../../../../../plugin/shared/consumer.ts";
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import type { Outcome } from "../../../refusal.ts";
import { errnoCode } from "../../../../../../plugin/shared/errors.ts";
import { fetchTimeoutSeconds } from "../../../../../../plugin/shared/drive/base-drift.ts";
import { ownParentDriver } from "./claim.ts";
import { fail } from "../../../../../../plugin/shared/drive/cli.ts";
import { setDrivenRemoteRef } from "../../../../../../plugin/shared/drive/driven-branch.ts";
import {
  acquire,
  type DriveLock,
  liveHolder,
  prLockName,
  release,
} from "./driver/locks.ts";
import {
  ghCall,
  git,
  gitCallTimeoutSeconds,
  gitIdentityEnv,
  unconcludedGitOpMarker,
} from "../../../../../../plugin/shared/drive/proc.ts";
import { repoOfUrl } from "../../../../../../plugin/shared/drive/repo-url.ts";
import { type ForgeLimit, forgeLimitOf, limitLine } from "./forge-limit.ts";
import {
  assertTreeMutationAllowed,
  resolveFenceContext,
} from "./state/lease.ts";
import { openStore, resolveStateDir, worktreeLockName } from "./state/store.ts";
import { currentIso } from "../../../../../../plugin/shared/time.ts";

/**
 * The remote the drive fetches from and pushes to for the clone at `root`:
 * `repository.remote`, else `origin` (`shared/consumer.ts`), the one
 * `guarded-push.ts` pushes to and `base-sync.ts` fetches the base from. `env`
 * governs both the configuration layers and which repository's configuration
 * is read (`JIG_CONSUMER_ROOT`). A setting it cannot use refuses rather than
 * falling back to `origin`.
 */
export function driveRemote(
  root: string,
  env: Record<string, string | undefined> = process.env,
): string {
  try {
    return remoteName(consumerRoot(root, env), env);
  } catch (err) {
    refuse(1, err instanceof Error ? err.message : String(err));
  }
}

/** Why the attach did not happen: the exit code and the message. */
export class AttachRefusal extends Error {
  /** 1 unreadable, 2 refused for the state named, 5 not open. */
  readonly code: 1 | 2 | 5;
  /** An unreadable pull request the forge's spent rate limit refused: when it resets. */
  readonly limit?: ForgeLimit;
  constructor(code: 1 | 2 | 5, message: string, limit?: ForgeLimit) {
    super(message);
    this.code = code;
    if (limit !== undefined) this.limit = limit;
  }
}

export interface Attached {
  pr: string;
  branch: string;
  remote: string;
  /** The pull request's head commit, as `gh` reported it. */
  head: string;
  worktree: string;
  detached: boolean;
  created: boolean;
  /** Set when a live driver holds this tree or the PR: nothing moved. */
  skipped?: string;
}

interface Options {
  /** The attach created this tree for the drive (`--place`). */
  created?: boolean;
  /** The caller holds this tree's and the PR's driver locks (`drive.ts`). */
  locksHeld?: boolean;
}

interface PrHead {
  branch: string;
  head: string;
  /** `owner/name` of the repository the head branch lives in. */
  repo: string;
  url?: string;
}

export function refuse(code: 1 | 2 | 5, message: string): never {
  throw new AttachRefusal(code, message);
}

/** The value of `read`, or its refusal as the attach's. */
export function admitted<T>(read: Outcome<T>): T {
  return read.ok ? read.value : refuse(2, `${read.code}: ${read.reason}`);
}

/** Refuse for `problem`, if there is one. */
export function refuseFor(problem: string | null): void {
  if (problem !== null) refuse(2, problem);
}

/** Bounded local git in `cwd`, scrubbed of an inherited GIT_DIR. */
export async function g(
  cwd: string,
  args: string[],
  timeoutSec = gitCallTimeoutSeconds(),
): Promise<{ code: number; stdout: string; stderr: string }> {
  const r = await git(args, {
    cwd,
    stderr: "pipe",
    timeoutSec,
    env: gitIdentityEnv(),
  });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

/** `g`'s trimmed output, or a refusal naming `what` could not be read. */
export async function out(
  cwd: string,
  args: string[],
  what: string,
): Promise<string> {
  const r = await g(cwd, args);
  if (r.code !== 0) refuse(1, `cannot read ${what}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** `path` with its links resolved, as git spells a worktree. */
export function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The pull request, read as every later call of the drive reads it: `gh`
 * from the tree, honouring an inherited `GH_REPO` like the rest of the drive
 * does, so the attach and the rounds select one repository. `requireOrigin`
 * then binds that repository to the drive's remote before anything is
 * fetched. Without a `remote` nothing is attached, and a fork's is read too.
 */
async function readPr(
  pr: string,
  cwd: string,
  remote?: string,
): Promise<PrHead> {
  const view = await ghCall(
    [
      "pr",
      "view",
      pr,
      "--json",
      "state,headRefName,headRefOid,isCrossRepository,headRepository,headRepositoryOwner,url",
    ],
    { cwd, stderr: "pipe" },
  );
  if (view.code !== 0) {
    const limit = forgeLimitOf(view);
    if (limit !== null)
      throw new AttachRefusal(
        1,
        `cannot read PR #${pr}: ${limitLine(limit)}`,
        limit,
      );
    refuse(1, `cannot read PR #${pr}: ${view.stderr.trim()}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(view.stdout);
  } catch (err) {
    refuse(1, `cannot read PR #${pr}: ${String(err)}`);
  }
  const meta = isRecord(parsed) ? parsed : {};
  if (typeof meta.state !== "string")
    refuse(1, `cannot read PR #${pr}: no state in ${view.stdout.trim()}`);
  if (meta.state !== "OPEN")
    refuse(5, `PR #${pr} is ${meta.state}, not OPEN — nothing to drive`);
  if (remote !== undefined && meta.isCrossRepository !== false)
    refuse(
      2,
      `PR #${pr} comes from a fork: the drive pushes only to '${remote}', so it cannot push its head`,
    );
  const branch = typeof meta.headRefName === "string" ? meta.headRefName : "";
  const head = typeof meta.headRefOid === "string" ? meta.headRefOid : "";
  if (branch === "" || !/^[0-9a-f]{40,64}$/.test(head))
    refuse(1, `PR #${pr} did not report its head branch and commit`);
  return {
    branch,
    head,
    repo: headRepository(meta, pr),
    ...(typeof meta.url === "string" ? { url: meta.url } : {}),
  };
}

/** `owner/name` of the repository a pull request's view says its head branch lives in. */
export function headRepository(
  meta: Record<string, unknown>,
  pr: string,
): string {
  const owner = isRecord(meta.headRepositoryOwner)
    ? meta.headRepositoryOwner.login
    : undefined;
  const name = isRecord(meta.headRepository)
    ? meta.headRepository.name
    : undefined;
  if (typeof owner !== "string" || typeof name !== "string")
    refuse(1, `PR #${pr} did not report its head repository`);
  return `${owner}/${name}`;
}

/**
 * The drive's `remote` must be the repository the pull request was read
 * from, for every URL it fetches from and pushes to: a fork or a related
 * repository shares
 * commit objects, so a fetched head commit proves nothing about which
 * repository it came from. Owner and name are compared, as `guarded-push.ts`
 * compares them, after resolving the transport host to the forge host.
 */
export async function requireOrigin(
  tree: string,
  pr: { repo: string; url?: string },
  number: string,
  remote: string,
): Promise<void> {
  const urls: string[] = [];
  for (const args of [
    ["remote", "get-url", "--all", remote],
    ["remote", "get-url", "--push", "--all", remote],
  ]) {
    const r = await g(tree, args);
    if (r.code !== 0)
      refuse(1, `cannot read the URL of '${remote}': ${r.stderr.trim()}`);
    urls.push(...r.stdout.split("\n").filter((u) => u !== ""));
  }
  for (const url of urls) {
    const repo = await repoOfUrl(url, undefined, undefined, pr.url, tree);
    if (repo.toLowerCase() !== pr.repo.toLowerCase())
      refuse(
        2,
        `PR #${number}'s head is in ${pr.repo}, but '${remote}' is ${repo === "" ? "an unresolved forge URL" : repo} (${url}) — gh read the pull request from another repository than this clone's (GH_REPO, gh repo set-default); drive it from a clone of ${pr.repo}`,
      );
  }
}

/** Refuse a tree with uncommitted changes or an unfinished operation. */
async function requireSettled(tree: string, which: string): Promise<void> {
  // This tree's own rules decide what its status reads: a branch switched to
  // since the attach began may no longer ignore the drive's `.context/`.
  await ignoreDriveContext(tree, false, "attach");
  const status = await g(tree, [
    "status",
    "--porcelain",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ]);
  if (status.code !== 0) refuse(1, `cannot read ${which}'s status`);
  if (status.stdout.trim() !== "")
    refuse(
      2,
      `${which} (${tree}) has uncommitted changes — commit or discard them first:\n${status.stdout.trimEnd()}`,
    );
  const op = await unconcludedGitOpMarker(gitCallTimeoutSeconds(), {
    cwd: tree,
    env: gitIdentityEnv(),
  });
  if (!op.ok) refuse(1, `cannot read whether ${which} is mid-operation`);
  if (op.marker !== null)
    refuse(
      2,
      `${which} (${tree}) is in an unfinished git operation (${op.marker}) — conclude or abort it first`,
    );
}

/**
 * Whether the tree holds uncommitted changes or an unfinished operation; a
 * status that cannot be read counts as holding them, so the tree stays put.
 */
async function holdsWork(tree: string): Promise<boolean> {
  const status = await g(tree, [
    "status",
    "--porcelain",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ]);
  if (status.code !== 0 || status.stdout.trim() !== "") return true;
  const op = await unconcludedGitOpMarker(gitCallTimeoutSeconds(), {
    cwd: tree,
    env: gitIdentityEnv(),
  });
  return !op.ok || op.marker !== null;
}

/** Is `a` an ancestor of (or equal to) `b`? */
async function ancestor(tree: string, a: string, b: string): Promise<boolean> {
  return (await g(tree, ["merge-base", "--is-ancestor", a, b])).code === 0;
}

/** The working tree of this clone that has `branch` checked out, if any. */
async function holderOf(tree: string, branch: string): Promise<string | null> {
  // NUL-separated: a path is printed as is, never quoted or escaped.
  const list = await out(
    tree,
    ["worktree", "list", "--porcelain", "-z"],
    "the clone's working trees",
  );
  let path: string | null = null;
  for (const field of list.split("\0")) {
    if (field.startsWith("worktree ")) path = field.slice("worktree ".length);
    else if (field === `branch refs/heads/${branch}` && path !== null)
      return canonical(path);
  }
  return null;
}

/** Where the drive's attach record lives for the tree at `tree`. */
async function gitDirOf(tree: string): Promise<string> {
  return out(tree, ["rev-parse", "--absolute-git-dir"], "the git directory");
}

/** Is `tree` the clone's primary checkout (its git dir is the common dir)? */
async function isPrimary(tree: string, gitDir: string): Promise<boolean> {
  const common = await out(
    tree,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    "the common git directory",
  );
  return canonical(common) === canonical(gitDir);
}

/**
 * Move this tree onto the head: the branch by name when `byName`, else the
 * head commit detached. Refuses when that would orphan a commit of a detached
 * head, or move the primary checkout off the branch it is on.
 */
async function moveTree(
  tree: string,
  pr: PrHead & { number: string; remote: string },
  current: { branch: string; sha: string; primary: boolean },
  byName: boolean,
): Promise<void> {
  if (current.primary)
    refuse(
      2,
      `this is the clone's primary checkout, on ${current.branch === "" ? "a detached head" : `'${current.branch}'`}: the drive does not move it.\nArm from here with /jig:drive-pr ${pr.number}, which creates a working tree for the PR (attach-pr.ts ${pr.number} --place).`,
    );
  if (current.branch === "") await requireReachable(tree, current.sha);
  if (!byName) {
    await must(tree, ["checkout", "--quiet", "--detach", pr.head]);
    return;
  }
  const local = await g(tree, [
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${pr.branch}^{commit}`,
  ]);
  if (local.code !== 0) {
    await must(tree, ["switch", "--quiet", "--create", pr.branch, pr.head]);
    await must(tree, [
      "branch",
      "--quiet",
      `--set-upstream-to=${pr.remote}/${pr.branch}`,
    ]);
    return;
  }
  const tip = local.stdout.trim();
  if (!(await ancestor(tree, tip, pr.head)))
    refuse(
      2,
      `the local branch '${pr.branch}' has commits PR #${pr.number}'s head does not — push or drop them first`,
    );
  await must(tree, ["switch", "--quiet", pr.branch]);
  await must(tree, ["merge", "--quiet", "--ff-only", pr.head]);
}

/** Refuse to leave a detached head whose commits no branch or remote holds. */
async function requireReachable(tree: string, sha: string): Promise<void> {
  const loose = await out(
    tree,
    ["rev-list", "--count", sha, "--not", "--branches", "--remotes"],
    "which of this tree's commits a branch holds",
  );
  if (loose !== "0")
    refuse(
      2,
      `this tree's detached head ${sha.slice(0, 12)} has ${loose} commit(s) no branch or remote holds; moving would orphan them — put them on a branch first`,
    );
}

async function must(tree: string, args: string[]): Promise<void> {
  const r = await g(tree, args);
  if (r.code !== 0)
    refuse(1, `git ${args.join(" ")} failed: ${r.stderr.trim()}`);
}

/** How many of a diverged tree's own commits its refusal names. */
const DIVERGED_LISTED = 20;

/** Bring a tree already on the head (by name or recorded) up to it. */
async function catchUp(
  tree: string,
  pr: PrHead & { number: string },
  sha: string,
  detached: boolean,
): Promise<void> {
  if (await ancestor(tree, pr.head, sha)) return;
  if (!(await ancestor(tree, sha, pr.head))) {
    // Name the tree's own commits, so the stop says what reconciling means.
    const own = await g(tree, [
      "log",
      "--no-decorate",
      "--format=%h %s",
      `--max-count=${DIVERGED_LISTED}`,
      `${pr.head}..${sha}`,
    ]);
    const commits =
      own.code === 0 && own.stdout.trim() !== ""
        ? `\n  Its commits the PR's head lacks (newest first, up to ${DIVERGED_LISTED}):\n${own.stdout
            .trimEnd()
            .split("\n")
            .map((line) => `    ${line}`)
            .join("\n")}`
        : "";
    refuse(
      2,
      `this tree's ${detached ? "head" : `branch '${pr.branch}'`} has diverged from PR #${pr.number}'s head ${pr.head.slice(0, 12)} — reconcile them first (rebase its own commits onto the PR's head, or reset to it and keep what is sound), then re-arm${commits}`,
    );
  }
  await must(
    tree,
    detached
      ? ["checkout", "--quiet", "--detach", pr.head]
      : ["merge", "--quiet", "--ff-only", pr.head],
  );
}

interface Current {
  branch: string;
  sha: string;
  primary: boolean;
  gitDir: string;
}

async function currentOf(tree: string): Promise<Current> {
  const gitDir = await gitDirOf(tree);
  const symbolic = await g(tree, [
    "symbolic-ref",
    "--quiet",
    "--short",
    "HEAD",
  ]);
  return {
    branch: symbolic.code === 0 ? symbolic.stdout.trim() : "",
    sha: await out(tree, ["rev-parse", "HEAD"], "this tree's head"),
    primary: await isPrimary(tree, gitDir),
    gitDir,
  };
}

/**
 * Whether this process is a pass of the driver holding both this tree's lock
 * and the PR's (`ownParentDriver`: `$DRIVE_PR_SESSION` and its acquisition,
 * `$DRIVE_PR_SESSION_STARTED`). That driver attached the tree at its start
 * and holds the locks for its passes, so a pass attaches under them, as the
 * driver's own attach does, rather than meeting its parent as a rival.
 */
async function heldForThisPass(pr: string): Promise<boolean> {
  const stateDir = await resolveStateDir();
  const tree = liveHolder(stateDir, await worktreeLockName());
  const holder = liveHolder(stateDir, prLockName(pr));
  return (
    tree !== null &&
    holder !== null &&
    ownParentDriver(tree) &&
    ownParentDriver(holder)
  );
}

/** Why a live driver keeps the attach from moving this tree, or `null`. */
async function liveDriver(pr: string): Promise<string | null> {
  const stateDir = await resolveStateDir();
  const tree = liveHolder(stateDir, await worktreeLockName());
  if (tree !== null)
    return `a live driver${tree.diag ? ` of PR #${tree.diag.pr}` : ""} holds this working tree`;
  const holder = liveHolder(stateDir, prLockName(pr));
  return holder === null
    ? null
    : `a live driver already holds PR #${pr}${holder.diag?.worktree ? ` in ${holder.diag.worktree}` : ""}`;
}

/** This tree's session-lease fence, held while `label` moves it. */
export async function treeFence(
  pr: string,
  label = "attach-pr.ts",
): Promise<{ release(): void } | null> {
  // The fence reads the state directory, which a first drive has not made yet.
  mkdirSync(await resolveStateDir(), { recursive: true });
  const ctx = await resolveFenceContext(label);
  if (ctx === null) return null;
  const lock = await assertTreeMutationAllowed(ctx, pr, label);
  return {
    release: () => {
      lock.release();
      lock.dispose();
    },
  };
}

/**
 * Put the tree on the head; whether it ended detached. A detached tree this
 * PR was attached to keeps its own commits on top of the head, and takes the
 * branch by name once no other tree holds it and it has none of its own.
 */
async function move(
  tree: string,
  target: PrHead & { number: string; remote: string },
  current: Current,
  holder: string | null,
): Promise<boolean> {
  if (current.branch === target.branch) {
    await catchUp(tree, target, current.sha, false);
    return false;
  }
  const recorded = await detachedTreeRecord((args) => g(tree, args));
  if (
    current.branch === "" &&
    recorded?.pr === Number(target.number) &&
    (holder !== null ||
      !(await ancestor(tree, current.sha, target.head)) ||
      (await holdsWork(tree)))
  ) {
    if (holder !== null) await requireHolderBehind(holder, target);
    await catchUp(tree, target, current.sha, true);
    return true;
  }
  if (holder !== null) await requireHolderBehind(holder, target);
  await moveTree(tree, target, current, holder === null);
  return holder !== null;
}

/**
 * Whether `move` leaves the tree where it is: at or past the PR's head, on
 * the head branch, or detached under this PR's record while another tree
 * holds the branch or the tree has commits of its own or uncommitted work. A
 * clean detached tree exactly at the head with the branch free takes the
 * branch by name, so it moves.
 */
async function staysInPlace(
  tree: string,
  target: PrHead & { number: string },
  current: Current,
  holder: string | null,
): Promise<boolean> {
  if (!(await ancestor(tree, target.head, current.sha))) return false;
  if (current.branch === target.branch) return true;
  if (current.branch !== "") return false;
  const recorded = await detachedTreeRecord((args) => g(tree, args));
  return (
    recorded?.pr === Number(target.number) &&
    (holder !== null || current.sha !== target.head || (await holdsWork(tree)))
  );
}

/**
 * Why the fetched branch tip is not the pull request's head. When a second
 * read still reports the same head, the pull request is behind its branch:
 * the forge has not taken the branch's last push, which it can take about a
 * minute to show; if it stays behind, closing and reopening the pull request
 * makes it. Otherwise (the head moved, or does not read
 * again) the branch was pushed again while attaching.
 */
async function tipMismatch(
  pr: string,
  tree: string,
  remote: string,
  head: PrHead,
  fetched: { code: number; stdout: string },
): Promise<string> {
  const number = String(Number.parseInt(pr, 10));
  const tip = fetched.code === 0 ? fetched.stdout.trim() : null;
  const again =
    tip === null
      ? null
      : await readPr(pr, tree, remote).catch((e: unknown) => {
          if (e instanceof AttachRefusal) return null;
          throw e;
        });
  if (tip !== null && again?.head === head.head)
    return `PR #${number} is behind its branch '${head.branch}': the pull request's head is ${head.head.slice(0, 12)}, the branch's head on '${remote}' is ${tip.slice(0, 12)} — the forge can take about a minute to show a push, so run the attach again, and if the pull request still shows this head after that, close and reopen it so the forge takes the branch's head`;
  return `the fetched '${head.branch}' is not PR #${number}'s head ${head.head.slice(0, 12)} (pushed again while attaching?) — run the attach again`;
}

/**
 * The driver locks a standalone attach takes, in `drive.ts`'s order (the
 * tree's, then the pull request's), so no driver starts on this tree or the
 * pull request while it moves the tree; released by the caller.
 */
async function takeDriverLocks(pr: string): Promise<DriveLock[]> {
  const stateDir = await resolveStateDir();
  const locks: DriveLock[] = [
    { stateDir, name: await worktreeLockName(), what: "worktree" },
    { stateDir, name: prLockName(pr), what: `PR #${pr}` },
  ];
  const taken: DriveLock[] = [];
  try {
    for (const lock of locks) {
      acquire(lock, pr);
      taken.push(lock);
    }
  } catch (e) {
    for (const lock of taken.reverse()) release(lock);
    throw e;
  }
  return taken;
}

/**
 * Attach PR `pr` to the working tree the process runs in. A live driver of
 * this tree (unless the caller holds its lock, or is that driver's pass) or of
 * the PR leaves it as it is and says so in `skipped`.
 *
 * The tree is read only once it is owned: alone, the attach takes both driver
 * locks; then, after the fetch, the tree's session-lease fence; and only then
 * reads the tree's head, cleanliness and reachable commits it moves on, so
 * nothing that commits in between is moved around. The drive state is
 * written after the fence is released, because a state write takes the
 * store's lock before a tree fence, and the attach must not take them in the
 * opposite order.
 */
export async function attachPr(
  pr: string,
  opts: Options = {},
): Promise<Attached> {
  const tree = canonical(
    await out(
      process.cwd(),
      ["rev-parse", "--show-toplevel"],
      "this working tree",
    ),
  );
  const remote = driveRemote(tree);
  const head = await readPr(pr, tree, remote);
  const number = String(Number.parseInt(pr, 10));
  const base = {
    pr: number,
    branch: head.branch,
    remote,
    head: head.head,
    worktree: tree,
    created: opts.created === true,
  };
  const locksHeld = opts.locksHeld === true || (await heldForThisPass(number));
  const live = locksHeld ? null : await liveDriver(number);
  if (live !== null) {
    const symbolic = await g(tree, ["symbolic-ref", "--quiet", "HEAD"]);
    return { ...base, detached: symbolic.code !== 0, skipped: live };
  }
  const held = admitted(await pendingHead(number));
  refuseFor(commitProblem(number, held, head.head, "its head now"));
  const locks = locksHeld ? [] : await takeDriverLocks(number);
  try {
    // Before any clean-tree check: the drive's own `.context/` files are
    // not uncommitted changes.
    await ignoreDriveContext(tree, false, "attach");
    await requireOrigin(tree, head, number, remote);
    const fetched = await fetchHead(tree, head.branch, remote);
    if (fetched !== null) refuse(1, fetched);
    // The fetched branch tip, not merely a commit object this clone holds:
    // a head pushed again between the read and the fetch leaves the PR's
    // reported commit behind the branch, and moving onto it would drive a
    // head the branch no longer has.
    const tip = await g(tree, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/remotes/${remote}/${head.branch}^{commit}`,
    ]);
    if (tip.code !== 0 || tip.stdout.trim() !== head.head)
      refuse(1, await tipMismatch(pr, tree, remote, head, tip));
    const fence = await treeFence(number);
    let detached: boolean;
    let created: boolean;
    try {
      const current = await currentOf(tree);
      // A tree the attach does not move keeps what it holds uncommitted for
      // the drive to handle, as on any re-arm; every other attach moves the
      // tree and needs it settled.
      const holder = await holderOf(tree, head.branch);
      const target = { ...head, number, remote };
      if (!(await staysInPlace(tree, target, current, holder)))
        await requireSettled(tree, "this working tree");
      const old = readDrivenTree(current.gitDir);
      detached = await move(tree, target, current, holder);
      refuseFor(await treeProblem(number, held, tree));
      created =
        opts.created === true ||
        (old?.pr === Number(number) && old.created === true);
      // The tree's record exists only while the tree is detached: on a
      // branch, the branch answers, and a stale record could only mislead.
      if (detached)
        writeDrivenTree(current.gitDir, {
          pr: Number(number),
          branch: head.branch,
          remote,
          created,
          head: head.head,
        });
      else removeDrivenTree(current.gitDir);
    } finally {
      fence?.release();
    }
    created = await recordState(number, tree, {
      branch: head.branch,
      remote,
      detached,
      created,
    });
    // Only the drive's own attach begins the drive: a placement alone leaves it held.
    if (held !== undefined && opts.locksHeld === true)
      await recordAdmittedLaunch(number, held);
    return { ...base, detached, created };
  } finally {
    for (const lock of locks.reverse()) release(lock);
  }
}

/** The tree holding the branch must hold nothing the PR's head lacks. */
async function requireHolderBehind(
  holder: string,
  pr: PrHead & { number: string },
): Promise<void> {
  try {
    statSync(holder);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT")
      refuse(
        1,
        `cannot inspect the working tree holding the branch (${holder}): ${String(error)}`,
      );
    // Keep the registration and branch intact for recovery. `move` still sees
    // the holder and attaches detached at the remote head instead of moving it.
    console.error(
      `attach: the working tree holding '${pr.branch}' (${holder}) is missing; local work may need recovery. Attaching detached at the remote head.`,
    );
    return;
  }
  await requireSettled(holder, "the working tree holding the branch");
  const ahead = await g(holder, [
    "rev-list",
    "--count",
    `${pr.head}..refs/heads/${pr.branch}`,
  ]);
  if (ahead.code !== 0)
    refuse(1, `cannot compare '${pr.branch}' in ${holder} with the PR's head`);
  if (ahead.stdout.trim() !== "0")
    refuse(
      2,
      `the working tree holding '${pr.branch}' (${holder}) has ${ahead.stdout.trim()} commit(s) PR #${pr.number}'s head does not — push them from there first, or the drive would work around them`,
    );
}

/** Fetch the head branch; the error, or `null` when it was fetched. */
async function fetchHead(
  tree: string,
  branch: string,
  remote: string,
): Promise<string | null> {
  const timeout = fetchTimeoutSeconds();
  if (!timeout.ok) return `DRIVE_PR_FETCH_TIMEOUT='${timeout.raw}' is invalid`;
  const r = await g(
    tree,
    [
      "fetch",
      "--quiet",
      remote,
      `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
    ],
    timeout.seconds,
  );
  return r.code === 0
    ? null
    : `cannot fetch '${branch}' from '${remote}': ${r.stderr.trim()}`;
}

/**
 * Copy the attach into the drive state; whether the tree was created for the
 * drive. That provenance outlives an attach by name, which removes the tree's
 * record: a later attach of the same tree keeps what the state says of it.
 */
async function recordState(
  pr: string,
  tree: string,
  record: Pick<DrivenTree, "branch" | "remote" | "created"> & {
    detached: boolean;
  },
): Promise<boolean> {
  const store = await openStore(pr);
  let created = record.created;
  await store.update((s) => {
    created ||=
      s.drivenBranch?.worktree === tree && s.drivenBranch.created === true;
    return {
      ...s,
      drivenBranch: {
        branch: record.branch,
        remote: record.remote,
        worktree: tree,
        detached: record.detached,
        created,
        at: currentIso(),
      },
    };
  });
  return created;
}

/**
 * Whether `DRIVE_PR_ATTACH=off` asks that no tree be moved; any value but
 * `on`, `off` or unset is a usage error, named for `script`.
 */
export function attachOff(script: string): boolean {
  const mode = process.env.DRIVE_PR_ATTACH ?? "";
  if (mode !== "" && mode !== "on" && mode !== "off")
    fail(2, `${script}: DRIVE_PR_ATTACH must be on or off (got '${mode}')`);
  return mode === "off";
}

/**
 * `DRIVE_PR_ATTACH=off` drives the tree as it stands. If a local run started
 * this drive, the pull request's head and the tree must then both be at the
 * commit the run was admitted at.
 */
async function admitAsItStands(pr: string): Promise<void> {
  const held = admitted(await pendingHead(pr));
  if (held === undefined) return;
  const tree = await out(
    process.cwd(),
    ["rev-parse", "--show-toplevel"],
    "this working tree",
  );
  const { head } = await readPr(pr, tree);
  refuseFor(commitProblem(pr, held, head, "its head now"));
  refuseFor(await treeProblem(pr, held, tree));
  await recordAdmittedLaunch(pr, held);
}

/** How many resets the attach waits for before it stops on the limit: a limit spent again at every reset is not waited out for good (`LIMIT_WAITS` between rounds). */
const ATTACH_LIMIT_WAITS = 3;

/**
 * A refusal of the attach: returns once the forge's limit was waited out and
 * the attach may read again, and otherwise ends the drive with the refusal's
 * code (`onNotOpen` first for a pull request not open).
 */
async function settleRefusal(
  e: AttachRefusal,
  mayWait: boolean,
  onNotOpen?: () => Promise<void>,
  onLimit?: (limit: ForgeLimit, mayWait: boolean) => Promise<true | number>,
): Promise<void> {
  if (e.limit !== undefined && onLimit !== undefined) {
    const answer = await onLimit(e.limit, mayWait);
    if (answer === true) return;
    fail(answer, `drive.ts: ${e.message}`);
  }
  if (e.code === 5) await onNotOpen?.();
  fail(e.code, `drive.ts: ${e.message}`);
}

/**
 * `attach` until it attaches, as `attachForDrive` runs it: a refusal ends
 * the drive with its code (`onNotOpen` first for a pull request not open),
 * and a read the forge's spent rate limit refused goes to `onLimit`, which
 * waits and reads again or names the exit to stop with.
 */
export async function attachThroughLimits<T>(
  attach: () => Promise<T>,
  onNotOpen?: () => Promise<void>,
  onLimit?: (limit: ForgeLimit, mayWait: boolean) => Promise<true | number>,
): Promise<T> {
  for (let waits = 0; ; waits++) {
    try {
      return await attach();
    } catch (e) {
      if (!(e instanceof AttachRefusal)) throw e;
      await settleRefusal(e, waits < ATTACH_LIMIT_WAITS, onNotOpen, onLimit);
    }
  }
}

/**
 * `drive.ts`'s attach, once it holds the tree's driver lock and the pull
 * request's. Skipped by a dry run, which moves nothing, and by
 * `DRIVE_PR_ATTACH=off`, which drives the tree as it stands (a harness that
 * prepares its trees itself) once it and the pull request's head are at the
 * commit a local run was admitted at. `onNotOpen` runs before a PR that is not open
 * ends the drive with exit 5, so the drive's end-of-drive cleanup runs on that
 * exit as it does when the round loop finds the PR closed. `onLimit` answers
 * a read the forge's spent rate limit refused, told whether the attach may
 * still wait (`ATTACH_LIMIT_WAITS`): `true` once it waited for the reset, and
 * the attach reads again, or the exit to stop with.
 */
export async function attachForDrive(
  pr: string,
  dryRun: boolean,
  onNotOpen?: () => Promise<void>,
  onLimit?: (limit: ForgeLimit, mayWait: boolean) => Promise<true | number>,
): Promise<void> {
  if (dryRun) return;
  if (attachOff("drive.ts"))
    return attachThroughLimits(() => admitAsItStands(pr), onNotOpen, onLimit);
  const attached = await attachThroughLimits(
    () => attachPr(pr, { locksHeld: true }),
    onNotOpen,
    onLimit,
  );
  setDrivenRemoteRef(attached.remote, attached.branch);
  console.error(
    attached.skipped !== undefined
      ? `attach: ${attached.skipped}; not attaching`
      : attached.detached
        ? `attach: PR #${pr} detached at ${attached.head.slice(0, 12)} in ${attached.worktree} (another working tree holds '${attached.branch}')`
        : `attach: PR #${pr} on '${attached.branch}' in ${attached.worktree}`,
  );
}
