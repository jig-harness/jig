/**
 * The base-branch commit a drive's autonomy policy is read from.
 *
 * `autonomy.max_level` and `autonomy.park_classes` bound what every agent in
 * the repository may decide, so a drive reads them from the pull request's
 * base branch rather than its own checkout (`shared/autonomy.ts`). The
 * driver resolves that commit and exports it as `$DRIVE_PR_POLICY_BASE`, to
 * its own reads and, through the inherited environment, to every pass. It
 * resolves it at startup and again before every round, so a newer base
 * commit, or a pull request retargeted at another base, applies to the next
 * round. The variable is always overwritten: a value inherited from whatever
 * launched the driver never stands. When the base cannot be resolved it is
 * left empty, which the reader treats as an unreadable policy and fails
 * closed.
 *
 * A stacked layer's base is the layer below, whose policy no one has
 * reviewed yet: the integration branch's commit goes out as
 * `$DRIVE_PR_POLICY_BOUND`, and the layer below can only narrow what that
 * policy allows. The settings that judge the pull request come from the
 * integration branch alone (`shared/drive/judgment-policy.ts`). The variable
 * is unset when the base is the integration branch. The
 * integration branch is never read from the checkout's own
 * `repository.base_branch`, which the pull request could set to its own base:
 * it is the `repository.base_branch` the repository's default branch commits
 * (reviewed policy), else that default branch itself.
 */
import { fail } from "../../../../../../../plugin/shared/cli.ts";
import {
  changedDriveJudgmentFields,
  drivesStackedLayer,
  POLICY_INTEGRATION_BRANCH,
} from "../../../../../../../plugin/shared/drive/judgment-policy.ts";
import { validateDriveJudgmentPolicy } from "../judgment-policy.ts";
import {
  POLICY_BASE_VARIABLE,
  POLICY_BOUND_VARIABLE,
  readSnapshotAt,
} from "../../../../../../../plugin/shared/autonomy.ts";
import {
  consumerRoot,
  readRemoteName,
} from "../../../../../../../plugin/shared/consumer.ts";
import {
  baseBranch,
  freshPrBaseRef,
} from "../../../../../../../plugin/shared/drive/overlay.ts";
import { isMapping } from "../../../../../../../plugin/shared/config-layers.ts";
import {
  git,
  gitCallTimeoutSeconds,
  gitIdentityEnv,
} from "../../../../../../../plugin/shared/drive/proc.ts";

/** The commit `ref` names in `root`, or the reason it names none. */
async function commitOf(
  root: string,
  ref: string,
): Promise<{ commit: string } | { error: string }> {
  const r = await git(
    ["-C", root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    {
      stderr: "pipe",
      timeoutSec: gitCallTimeoutSeconds(),
      env: gitIdentityEnv(),
    },
  );
  const commit = r.stdout.trim();
  return r.code === 0 && commit !== ""
    ? { commit }
    : {
        error: `${ref} does not name a commit in this clone${r.stderrTail ? ` (${r.stderrTail.trim()})` : ""}`,
      };
}

/**
 * Bring the tracking ref `ref` (`refs/remotes/<remote>/<branch>`) up to the
 * remote's current tip, or say why it could not: a policy read off a stale
 * snapshot could still carry permission the base has since withdrawn.
 */
async function refreshTrackingRef(
  root: string,
  ref: string,
): Promise<{ commit: string; branch: string } | { error: string }> {
  const remote = readRemoteName(root);
  if ("error" in remote) return remote;
  const prefix = `refs/remotes/${remote.remote}/`;
  if (!ref.startsWith(prefix)) return { error: `${ref} is not a tracking ref` };
  const branch = ref.slice(prefix.length);
  const observed = await git(
    ["-C", root, "ls-remote", "--refs", remote.remote, `refs/heads/${branch}`],
    {
      stderr: "pipe",
      timeoutSec: gitCallTimeoutSeconds(),
      env: gitIdentityEnv(),
    },
  );
  // `ls-remote` treats its patterns as globs.  A branch that disappeared can
  // therefore still leave a similarly named ref (or tag) in the response; a
  // policy proof may use only the exact branch it asked to observe.
  const exact = observed.stdout
    .split("\n")
    .map((line) => line.split("\t", 2))
    .find((fields) => fields[1] === `refs/heads/${branch}`);
  const commit = exact?.[0] ?? "";
  if (observed.code !== 0 || !/^[0-9a-f]{40}$/.test(commit))
    return {
      error: `cannot fetch ${remote.remote}/${branch}, so its current commit is unknown${observed.stderrTail ? ` (${observed.stderrTail.trim()})` : ""}`,
    };
  const r = await git(
    [
      "-C",
      root,
      "fetch",
      "--quiet",
      "--no-write-fetch-head",
      remote.remote,
      commit,
    ],
    {
      stderr: "pipe",
      timeoutSec: gitCallTimeoutSeconds(),
      env: gitIdentityEnv(),
    },
  );
  if (r.code !== 0)
    return {
      error: `cannot fetch ${remote.remote}/${branch}, so its current commit is unknown${r.stderrTail ? ` (${r.stderrTail.trim()})` : ""}`,
    };
  // The immutable object named above belongs to this observation. Do not read
  // the shared tracking ref: another worktree may advance it between fetch and
  // policy parsing.
  const verified = await commitOf(root, commit);
  return "error" in verified ? verified : { commit: verified.commit, branch };
}

/** A freshly fetched base-branch commit (and integration bound for a stack), or why it failed. */
export type ResolvedPolicyBase =
  | { commit: string; branch: string; bound?: string; boundBranch?: string }
  | { error: string };

/**
 * Resolve pull request `pr`'s freshly fetched base-branch commit (and, for a
 * stacked base, the freshly fetched integration-branch bound commit) without
 * modifying `process.env`.
 */
export async function resolvePolicyBase(
  pr: string,
  root: string = consumerRoot(),
): Promise<ResolvedPolicyBase> {
  const base = await freshPrBaseRef(root, pr, gitCallTimeoutSeconds());
  if ("error" in base) return base;
  const resolved = await refreshTrackingRef(root, base.ref);
  if ("error" in resolved) return resolved;
  const bound = await integrationBound(root, base.ref, resolved);
  if (bound !== null && "error" in bound) return bound;
  return bound === null
    ? resolved
    : { ...resolved, bound: bound.commit, boundBranch: bound.branch };
}

/**
 * Resolve pull request `pr`'s base-branch commit and export it as
 * `$DRIVE_PR_POLICY_BASE`; empty when it cannot be resolved. Returns the
 * commit, or the reason it could not be resolved, for the caller to print
 * beside the autonomy line.
 */
async function exportPolicyBase(
  pr: string,
  root: string = consumerRoot(),
): Promise<{ commit: string } | { error: string }> {
  const result = await resolvePolicyBase(pr, root);
  const failed = "error" in result;
  process.env[POLICY_BASE_VARIABLE] = failed ? "" : result.commit;
  if (failed) process.env.DRIVE_PR_POLICY_BASE_UNREADABLE = "1";
  else delete process.env.DRIVE_PR_POLICY_BASE_UNREADABLE;
  if (failed) delete process.env[POLICY_INTEGRATION_BRANCH];
  else
    process.env[POLICY_INTEGRATION_BRANCH] =
      result.boundBranch ?? result.branch;
  if (!failed && result.bound !== undefined)
    process.env[POLICY_BOUND_VARIABLE] = result.bound;
  else delete process.env[POLICY_BOUND_VARIABLE];
  return failed ? result : { commit: result.commit };
}

/**
 * The integration branch's current commit when `baseRef` is another branch
 * (a stacked layer's base), `null` when the base is the integration branch,
 * or the reason it cannot be resolved.
 */
async function integrationBound(
  root: string,
  baseRef: string,
  base: { commit: string },
): Promise<{ commit: string; branch: string } | { error: string } | null> {
  const remote = readRemoteName(root);
  if ("error" in remote) return remote;
  const defaultBranch = await baseBranch(root, gitCallTimeoutSeconds(), true);
  if (defaultBranch === null)
    return {
      error:
        "the integration branch is unknown, so a stacked base's policy cannot be bounded by it",
    };
  const declared = await declaredIntegrationBranch(
    root,
    remote.remote,
    defaultBranch,
    baseRef === `refs/remotes/${remote.remote}/${defaultBranch}`
      ? base
      : undefined,
  );
  if (declared !== null && "error" in declared) return declared;
  const branch = declared?.branch ?? defaultBranch;
  const ref = `refs/remotes/${remote.remote}/${branch}`;
  if (ref === baseRef) return null;
  return await refreshTrackingRef(root, ref);
}

/**
 * The `repository.base_branch` the default branch's own commit declares, or
 * `null` when it declares none (or `DRIVE_PR_BASE_BRANCH`, the driver's own
 * environment, already named the branch). The default branch is the one
 * place a reviewed change to the setting lands, so a configuration that
 * names an integration branch other than the remote's default is honoured
 * without trusting the pull request's checkout.
 */
async function declaredIntegrationBranch(
  root: string,
  remote: string,
  defaultBranch: string,
  observedDefault?: { commit: string },
): Promise<{ branch: string } | { error: string } | null> {
  if ((process.env.DRIVE_PR_BASE_BRANCH ?? "").trim() !== "") return null;
  const ref = `refs/remotes/${remote}/${defaultBranch}`;
  // If the PR already targets the default branch, reuse the exact fetched
  // observation that supplied its policy. A second fetch could observe a
  // revoked policy yet leave the earlier commit in force for this evaluation.
  const at = observedDefault ?? (await refreshTrackingRef(root, ref));
  if (!("commit" in at)) return at;
  const snapshot = readSnapshotAt(
    at.commit,
    POLICY_BASE_VARIABLE,
    "default",
    process.env,
    root,
  );
  if (snapshot.from !== "base")
    return {
      error:
        snapshot.from === "unreadable"
          ? snapshot.reason
          : "the default branch's configuration cannot be read",
    };
  const repo = snapshot.values.repository;
  const name = isMapping(repo) ? repo.base_branch : undefined;
  if (name === undefined || name === null) return null;
  return typeof name === "string" && /^[^\s~^:?*[\\]+$/.test(name)
    ? { branch: name }
    : { error: `repository.base_branch at ${ref} is not a branch name` };
}

/** The line that says why the policy fails closed, or `null` when it reads. */
function policyBaseNotice(
  resolved: { commit: string } | { error: string },
): string | null {
  return "error" in resolved
    ? `autonomy policy: ${resolved.error}; the policy fails closed (attended, every decision parked under human-decision) until the base branch reads`
    : null;
}

const announcedFields = new Set<string>();

/** Refresh the driver policy before making decisions or arming another pass. */
export async function announcePolicyBase(pr: string): Promise<void> {
  const resolved = await exportPolicyBase(pr);
  if ("error" in resolved)
    fail(
      1,
      `drive policy cannot read the base configuration: ${resolved.error}`,
    );
  validateDriveJudgmentPolicy();
  const changed = changedDriveJudgmentFields().filter(
    (field) => !announcedFields.has(field),
  );
  if (changed.length > 0) {
    for (const field of changed) announcedFields.add(field);
    const [branch, stack] = drivesStackedLayer()
      ? ["integration branch", " or a layer below it"]
      : ["base", ""];
    console.error(
      `drive policy: using ${branch} values for settings changed by this pull request${stack}: ${changed.join(", ")}`,
    );
  }
}

/**
 * Standalone announcements and summary enumeration resolve the pull request's
 * base for readers such as draft-skipping reviewers. A driver pass already
 * inherits that commit.
 */
export async function announcePolicyBaseForCaller(pr: string): Promise<void> {
  const target = process.env.DRIVE_PR_TARGET?.trim();
  if (target === pr) return;
  const resolved = await exportPolicyBase(pr);
  if (target && "error" in resolved)
    fail(
      1,
      `drive policy cannot read the base configuration: ${resolved.error}`,
    );
  const notice = policyBaseNotice(resolved);
  if (notice !== null) console.error(notice);
}
