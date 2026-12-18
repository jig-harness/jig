// Scope: the ref the gates diff a change against. Test selection and the
// package-boundary check must diff against the branch the pull request
// targets: against the default branch, a branch based on an integration
// branch would pick up every change the integration branch has diverged by.
import { JigError } from "../plugin/shared/errors.ts";
import { loadLayeredConfig, valueAt } from "../plugin/shared/config-layers.ts";
import { remoteName } from "../plugin/shared/consumer.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../plugin/shared/guarded-git-spawn.ts";

/** The ref namespace a remote's branches live under, as `git` spells it in full. */
const remotePrefix = (remote: string): string => `refs/remotes/${remote}/`;

/**
 * A branch's remote-tracking ref in its full namespace, so a local branch or
 * a tag of the same name cannot answer for it when git reads it as a revision.
 */
const trackingRef = (remote: string, branch: string): string =>
  `${remotePrefix(remote)}${branch}`;

/** The ref used when nothing names a base: what the gates always diffed against. */
export const FALLBACK_BASE_REF = trackingRef("origin", "main");

type Env = Record<string, string | undefined>;

/**
 * A configured string, or `undefined` when the field is absent. A field that is
 * present must be a nonempty string: an explicit `null` overrides a lower
 * layer's value, so reading it as absent would switch the comparison baseline
 * without anyone asking.
 */
function setting(value: unknown, source: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "")
    throw new JigError("config-invalid", `${source} must be a nonempty string`);
  return value.trim();
}

/** Why `git` refuses the name as a branch: no option, range, reflog or lock spelling. */
function branchProblem(name: string): string | undefined {
  if (name.startsWith("-") || name === "@") return "it reads as an option";
  const check = spawnSync("git", ["check-ref-format", `refs/heads/${name}`], {
    stdio: ["ignore", "ignore", "pipe"],
    env: withoutLeakyGitEnv(),
  });
  if (check.error)
    throw new JigError(
      "config-invalid",
      `could not run git to check ${JSON.stringify(name)}: ${check.error.message}`,
    );
  return check.status === 0
    ? undefined
    : `git refuses it as a ref name${(check.stderr ?? "").trim() ? `: ${check.stderr.trim()}` : ""}`;
}

function branchName(name: string, source: string): string {
  const problem = branchProblem(name);
  if (problem !== undefined)
    throw new JigError(
      "config-invalid",
      `${source} is not a branch name (${problem}): ${JSON.stringify(name)}`,
    );
  return name;
}

/**
 * The remote's default branch from the clone's `<remote>/HEAD`. Only the
 * answers git gives for "this clone has no such symbolic ref" (exit 1 under
 * `--quiet`) mean absent; any other failure, or a ref that does not name a
 * branch of the remote, is refused so the comparison baseline is never chosen
 * from an unreadable repository.
 */
function remoteHeadBranch(root: string, remote: string): string | undefined {
  const ref = `refs/remotes/${remote}/HEAD`;
  const child = spawnSync("git", ["-C", root, "symbolic-ref", "--quiet", ref], {
    stdio: ["ignore", "pipe", "pipe"],
    env: withoutLeakyGitEnv(),
  });
  if (child.error)
    throw new JigError(
      "config-invalid",
      `could not run git to read ${remote}/HEAD: ${child.error.message}`,
    );
  if (child.status === 1) return undefined;
  const target = (child.stdout ?? "").trim();
  const prefix = remotePrefix(remote);
  if (child.status !== 0)
    throw new JigError(
      "config-invalid",
      `git could not read ${ref} (exit ${child.status ?? "none"})${(child.stderr ?? "").trim() ? `: ${child.stderr.trim()}` : ""}`,
    );
  if (!target.startsWith(prefix))
    throw new JigError(
      "config-invalid",
      `${ref} points at ${JSON.stringify(target)}, which is not a branch of ${remote}`,
    );
  return branchName(target.slice(prefix.length), ref);
}

/**
 * The full remote-tracking ref (`refs/remotes/<remote>/<branch>`) a change is
 * diffed against, in the order drive-pr resolves the pull request's base:
 * `DRIVE_PR_BASE_BRANCH`, then
 * `repository.base_branch`, then the clone's `<remote>/HEAD`. The remote is
 * `repository.remote`, read and validated as the drive-pr skill reads it,
 * else `origin`. When none answers the base is `refs/remotes/origin/main`.
 */
export function resolveBaseRef(root: string, env: Env = process.env): string {
  const remote = remoteName(root, env);
  const { values } = loadLayeredConfig(root, env);
  const fromEnv = env.DRIVE_PR_BASE_BRANCH?.trim() || undefined;
  if (fromEnv !== undefined)
    return trackingRef(remote, branchName(fromEnv, "DRIVE_PR_BASE_BRANCH"));
  const configured = setting(
    valueAt(values, "repository.base_branch"),
    "repository.base_branch",
  );
  if (configured !== undefined)
    return trackingRef(
      remote,
      branchName(configured, "repository.base_branch"),
    );
  const derived = remoteHeadBranch(root, remote);
  if (derived !== undefined) return trackingRef(remote, derived);
  return FALLBACK_BASE_REF;
}
