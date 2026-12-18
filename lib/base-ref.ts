// Scope: the ref the gates diff a change against. Test selection and the
// package-boundary check must diff against the branch the pull request
// targets: against the default branch, a branch based on an integration
// branch would pick up every change the integration branch has diverged by.
import { JigError } from "../plugin/shared/errors.ts";
import { loadLayeredConfig, valueAt } from "../plugin/shared/config-layers.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../plugin/shared/guarded-git-spawn.ts";

/** The ref used when nothing names a base: what the gates always diffed against. */
export const FALLBACK_BASE_REF = "origin/main";

const DEFAULT_REMOTE = "origin";
/** A branch name `git` accepts as one ref component path, and no option. */
const BRANCH_NAME = /^(?!-)[^\s~^:?*[\\]+$/;

type Env = Record<string, string | undefined>;

function setting(value: unknown, source: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim() === "")
    throw new JigError("config-invalid", `${source} must be a nonempty string`);
  return value.trim();
}

function branchName(name: string, source: string): string {
  if (!BRANCH_NAME.test(name))
    throw new JigError(
      "config-invalid",
      `${source} is not a branch name: ${JSON.stringify(name)}`,
    );
  return name;
}

/** The remote's default branch from the clone's `<remote>/HEAD`, if it has one. */
function remoteHeadBranch(root: string, remote: string): string | undefined {
  const child = spawnSync(
    "git",
    [
      "-C",
      root,
      "symbolic-ref",
      "--quiet",
      "--short",
      `refs/remotes/${remote}/HEAD`,
    ],
    { stdio: ["ignore", "pipe", "pipe"], env: withoutLeakyGitEnv() },
  );
  const name = child.stdout.trim();
  return child.status === 0 && name.startsWith(`${remote}/`)
    ? name.slice(remote.length + 1)
    : undefined;
}

/**
 * The remote-qualified ref a change is diffed against, in the order drive-pr
 * resolves the pull request's base: `DRIVE_PR_BASE_BRANCH`, then
 * `repository.base_branch`, then the clone's `<remote>/HEAD`. The remote is
 * `repository.remote`, else `origin`. When none answers the base is
 * `origin/main`.
 */
export function resolveBaseRef(root: string, env: Env = process.env): string {
  const { values } = loadLayeredConfig(root, env);
  const remote =
    setting(valueAt(values, "repository.remote"), "repository.remote") ??
    DEFAULT_REMOTE;
  const fromEnv = env.DRIVE_PR_BASE_BRANCH?.trim() || undefined;
  if (fromEnv !== undefined)
    return `${remote}/${branchName(fromEnv, "DRIVE_PR_BASE_BRANCH")}`;
  const configured = setting(
    valueAt(values, "repository.base_branch"),
    "repository.base_branch",
  );
  if (configured !== undefined)
    return `${remote}/${branchName(configured, "repository.base_branch")}`;
  const derived = remoteHeadBranch(root, remote);
  if (derived !== undefined && BRANCH_NAME.test(derived))
    return `${remote}/${derived}`;
  return FALLBACK_BASE_REF;
}
