/**
 * Holding a drive's first worktree to the head commit `jig run` admitted.
 *
 * `jig run` proves the configuration at the pull request's head commit and
 * hands that commit on (`harness:local/launch-proof.ts`). Until a drive of
 * that launch has begun, placement and every attach require the pull
 * request's head, and the worktree they leave, to be exactly that commit; a
 * head pushed since was never proven. The drive that begins there records the
 * launch in the drive state (`admittedLaunch`), and from then on the head
 * moves with the drive's own pushes, so its passes and a later arm in the same
 * launch are not held to it. A new launch proves the head it finds and is held
 * to that one.
 *
 * A process no local run started, and a pull request the run opened itself,
 * have no admitted commit, and nothing here applies.
 */
import { OVERLAY_RELPATH } from "../../../../../../plugin/shared/config-layers.ts";
import {
  git,
  gitCallTimeoutSeconds,
  gitIdentityEnv,
} from "../../../../../../plugin/shared/drive/proc.ts";
import {
  type AdmittedHead,
  admittedHead,
} from "../../../local/launch-proof.ts";
import type { Outcome } from "../../../refusal.ts";
import { openStore } from "./state/store.ts";

/** The commit this launch admitted PR `pr` at, whether or not its drive began. */
export const launchedHead = (
  pr: string,
  env: Record<string, string | undefined> = process.env,
): Outcome<AdmittedHead | undefined> => admittedHead(env, Number(pr));

/** The admitted commit PR `pr` is still held to, or nothing once this launch's drive began. */
export async function pendingHead(
  pr: string,
): Promise<Outcome<AdmittedHead | undefined>> {
  const admitted = launchedHead(pr);
  if (!admitted.ok || admitted.value === undefined) return admitted;
  const { state } = (await openStore(pr)).read();
  return state.admittedLaunch === admitted.value.launch
    ? { ok: true, value: undefined }
    : admitted;
}

/** Why `commit`, which is `what`, is not the admitted one, or `null`. */
export function commitProblem(
  pr: string,
  admitted: AdmittedHead,
  commit: string,
  what: string,
): string | null {
  return commit === admitted.commit
    ? null
    : `authority-unverified: PR #${pr} was admitted at ${admitted.commit.slice(0, 12)}, but ${what} is ${commit.slice(0, 12)}, whose configuration was not proven — push any commits of your own that the pull request lacks, then start the local run again`;
}

/**
 * Why the worktree at `tree` is not the admitted commit, or `null`. Its
 * configuration file must be the commit's too: one edited, staged or ignored
 * there is what the drive would read instead of what was proven.
 */
export async function treeProblem(
  pr: string,
  admitted: AdmittedHead,
  tree: string,
): Promise<string | null> {
  const ask = (args: string[]) =>
    git(args, {
      cwd: tree,
      stderr: "pipe",
      timeoutSec: gitCallTimeoutSeconds(),
      env: gitIdentityEnv(),
    });
  const head = await ask(["rev-parse", "--verify", "HEAD^{commit}"]);
  const config = await ask([
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignored",
    "--",
    `:(top)${OVERLAY_RELPATH}`,
  ]);
  if (head.code !== 0 || config.code !== 0)
    return `authority-unverified: cannot read whether ${tree} is at the commit PR #${pr} was admitted at`;
  return (
    commitProblem(pr, admitted, head.stdout.trim(), `the worktree ${tree}`) ??
    (config.stdout.trim() === ""
      ? null
      : `authority-unverified: ${OVERLAY_RELPATH} in ${tree} is not the one PR #${pr} was admitted with — commit and push it, or discard it, then start the local run again`)
  );
}

/** Record that this launch's drive of PR `pr` began at the admitted commit. */
export async function recordAdmittedLaunch(
  pr: string,
  { launch }: AdmittedHead,
): Promise<void> {
  await (await openStore(pr)).update((s) => ({ ...s, admittedLaunch: launch }));
}
