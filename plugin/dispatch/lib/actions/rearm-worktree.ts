import {
  localContext,
  output,
  withLimit,
} from "../../../shared/orca-workspace/runner.ts";
import { attempt } from "../../../shared/outcome.ts";
import { sameReplacement } from "../runtime/replacement-setup.ts";
import type { Opened } from "./launch.ts";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { worktreePathKey } from "../../../skills/drive-pr/scripts/lib/state/actor.ts";
import { cloneId } from "../../../skills/drive-pr/scripts/lib/state/ledger-mirror.ts";
import { peekCloneKey } from "../../../skills/drive-pr/scripts/lib/state/clone-key.ts";
import { git, gitIdentityEnv } from "../../../shared/proc.ts";
import { probeCloneKey } from "../host-drivers.ts";
import type { Action, DrivenPr, RepoTarget } from "../types.ts";
import type { SessionsReport, Workspace } from "../runtime/port.ts";
import type { RemovedTree } from "../runtime/superseded-head.ts";
import { failureText } from "../../../shared/failure-text.ts";

/** A proven mismatch requires readable identities. */
export async function originalTree(
  path: string,
  actor: string,
  clone: string,
): Promise<{ why: string; proven: boolean } | null> {
  try {
    if (`wt-${worktreePathKey(realpathSync(path))}` !== actor)
      return {
        why: `${path}: its actor differs from the stopped driver's ${actor}`,
        proven: true,
      };
    const common = await git(["rev-parse", "--git-common-dir"], {
      cwd: path,
      env: gitIdentityEnv(),
      stderr: "pipe",
      timeoutSec: 10,
    });
    if (common.code !== 0)
      return {
        why: `${path}: its clone identity cannot be read (git exit ${common.code}: ${common.stderr.trim()})`,
        proven: false,
      };
    const local = peekCloneKey(resolve(path, common.stdout.trim()));
    if (local !== null && cloneId(local) === clone) return null;
    return {
      why: `${path}: its clone identity ${local === null ? "missing" : cloneId(local)} differs from the stopped driver's ${clone}`,
      proven: local !== null,
    };
  } catch (error) {
    return {
      why: `${path}: its original-tree identity cannot be read: ${failureText(error)}`,
      proven:
        error instanceof Error &&
        (error as NodeJS.ErrnoException).code === "ENOENT",
    };
  }
}

/** A missing original can be replaced only in its own clone, with no competing checkout or work to recover. */
export function replacementFor(
  repo: RepoTarget,
  pr: DrivenPr,
  sessions: SessionsReport,
  action: Action,
  previous: readonly string[] | undefined,
  original: (Opened & { missingOriginal?: true }) | undefined,
): RemovedTree | string | undefined {
  if (
    !original ||
    (!original.missingOriginal && !("workspace" in original)) ||
    !previous ||
    pr.evidence.replaceable !== true ||
    action.redrive?.tree ||
    action.redrive?.uncleanTree ||
    !sessions.ok ||
    typeof pr.evidence.rearmRequestId !== "number"
  )
    return undefined;
  return eligibleReplacement(
    repo,
    pr,
    sessions.workspaces,
    previous,
    pr.evidence.rearmRequestId,
    original.missingOriginal === true,
  );
}

function eligibleReplacement(
  repo: RepoTarget,
  pr: DrivenPr,
  workspaces: Workspace[],
  previous: readonly string[],
  request: number,
  missing: boolean,
): RemovedTree | string | undefined {
  const candidates = workspaces.filter(
    (w) => w.prs.includes(pr.number) || w.branch === pr.head,
  );
  const [candidate] = candidates;
  if (
    candidates.length > 1 ||
    (candidate &&
      (candidate.branch !== pr.head ||
        candidate.prs.some((n) => n !== pr.number) ||
        candidate.agents.length ||
        candidate.unverifiableTerminals))
  )
    return undefined;
  const probe = probeCloneKey(repo.path);
  if (!probe.ok)
    return `cannot tell whether the stopped driver's tree can be replaced: ${probe.failure.reason}`;
  const key = probe.value;
  if (key === null || cloneId(key) !== pr.evidence.driverClone)
    return undefined;
  const removed = {
    actor: String(pr.evidence.driverActor),
    previous,
    clone: key,
    pr: pr.number,
    request,
    ...(candidate ? { listed: candidate.path } : {}),
  };

  if (!candidate) return missing ? removed : undefined;
  const proof = attempt("unreadable", "replacement checkout", () => {
    const ctx = withLimit(localContext(), 10000);
    const head = ctx.run(["git", "-C", candidate.path, "rev-parse", "HEAD"]);
    if (head.status !== 0)
      return `cannot read the replacement head (exit ${head.status}): ${output(head)}`;
    return sameReplacement(
      ctx,
      candidate.path,
      pr.head,
      head.stdout.trim(),
      removed,
    )
      ? removed
      : undefined;
  });
  return proof.ok ? proof.value : proof.failure.reason;
}
