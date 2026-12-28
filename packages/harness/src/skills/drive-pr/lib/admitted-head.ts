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
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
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
import { readRegularSync } from "../../../bounded.ts";
import { blobSha1 } from "../../../digest.ts";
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

/** Why `commit`, which is `what`, is not the admitted one, or `null`, as when none is `admitted`. */
export function commitProblem(
  pr: string,
  admitted: AdmittedHead | undefined,
  commit: string,
  what: string,
): string | null {
  return admitted === undefined || commit === admitted.commit
    ? null
    : `authority-unverified: PR #${pr} was admitted at ${admitted.commit.slice(0, 12)}, but ${what} is ${commit.slice(0, 12)}, whose configuration was not proven — push any commits of your own that the pull request lacks, then start the local run again`;
}

/** The blob a `git ls-tree` line names, nothing for no line, and no blob's ID for what is not a file. */
const blobOf = (listed: string): string | undefined =>
  listed === ""
    ? undefined
    : (/^100(?:644|755) blob ([0-9a-f]{40})\t/.exec(listed)?.[1] ?? "");

/**
 * Whether the configuration file on disk at `tree` is `blob`, the commit's, or
 * absent where the commit has none. The bytes are read as the drive's own
 * loader reads them, past the index's assume-unchanged and skip-worktree bits,
 * a content filter and a replaced object; only the line endings of a CRLF
 * checkout, which YAML reads alike, may differ.
 */
function holdsConfig(tree: string, blob: string | undefined): boolean {
  const file = join(tree, OVERLAY_RELPATH);
  const linked = [dirname(file), file].some((path) =>
    lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink(),
  );
  if (linked) return false;
  const read = readRegularSync(file, OVERLAY_RELPATH, undefined);
  if (!read.ok) return read.missing === true && blob === undefined;
  const lf = read.bytes.toString("latin1").replaceAll("\r\n", "\n");
  return [read.bytes, Buffer.from(lf, "latin1")].some(
    (bytes) => blobSha1(bytes) === blob,
  );
}

/**
 * Why the worktree at `tree` is not the admitted commit, or `null`, as when
 * none is `admitted`. Its configuration file must be the commit's too, on disk
 * and in the index: one edited, staged or ignored there is what the drive
 * would read or commit instead of what was proven.
 */
export async function treeProblem(
  pr: string,
  admitted: AdmittedHead | undefined,
  tree: string,
): Promise<string | null> {
  if (admitted === undefined) return null;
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
  const listed = await ask([
    "--no-replace-objects",
    "ls-tree",
    "--full-tree",
    head.stdout.trim(),
    "--",
    OVERLAY_RELPATH,
  ]);
  if (head.code !== 0 || config.code !== 0 || listed.code !== 0)
    return `authority-unverified: cannot read whether ${tree} is at the commit PR #${pr} was admitted at`;
  return (
    commitProblem(pr, admitted, head.stdout.trim(), `the worktree ${tree}`) ??
    (config.stdout.trim() === "" && holdsConfig(tree, blobOf(listed.stdout))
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
