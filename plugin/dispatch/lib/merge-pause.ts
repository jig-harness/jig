/** Host-wide stop for delegated merge attempts. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { jigHome } from "../../shared/config-layers.ts";
import { readHostLocalFile } from "../../shared/host-local-file.ts";
import {
  pendingMergeVerification,
  recordMergeMismatch,
  releaseMergeVerification,
} from "./merge-journal.ts";
import { mergeNeedNotice, hostMergeNeedNotice } from "./notices.ts";
import type { Action } from "./types.ts";

function pausePath(): string {
  return join(jigHome(), "merge.pause");
}

/** The host's stop: `read` is false when the stop file could not be read, which stops merges too. */
export function hostStop(): { reason: string; read: boolean } | null {
  const local = readHostLocalFile(pausePath());
  if (!local.ok) return { reason: local.failure.reason, read: false };
  return local.value === null
    ? null
    : { reason: "host-local merge.pause is present", read: true };
}

function writeMergePause(reason: string): { reason: string; stopped: boolean } {
  try {
    writeFileSync(pausePath(), `${reason}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST")
      return {
        stopped: false,
        reason: `${reason} The host stop file could not be written (${code ?? "unknown error"}). The unfinished verification keeps this host paused.`,
      };
  }
  return {
    stopped: true,
    reason: `${reason} Delegated merges on this host are paused by merge.pause.`,
  };
}

/** Apply the host stop and preserve the mismatch evidence in the person need. */
export function mergeVerificationNeed(
  slug: string,
  pr: number,
  url: string,
  head: string,
  failure: string,
): { action: Action; stopped: boolean } {
  const { reason, stopped } = writeMergePause(failure);
  return {
    stopped,
    action: {
      stage: "notify",
      target: `PR #${pr}`,
      record: "forge",
      cause: "needs-person",
      reason,
      evidence: { head },
      notice: mergeNeedNotice(
        slug,
        pr,
        url,
        reason,
        `unverified at head ${head}`,
      ),
    },
  };
}

/**
 * The need a pending verification raises when the tick that finds it belongs
 * to another repository: the stop and the mismatch evidence are host-wide,
 * so the notice carries the host identity — one delivery at any repository
 * suppresses it at the others — and its target names the pending pull
 * request without reading as the visited repository's own.
 */
function hostMergeVerificationNeed(
  slug: string,
  pr: number,
  url: string,
  head: string,
  failure: string,
): { action: Action; stopped: boolean } {
  const { reason, stopped } = writeMergePause(failure);
  return {
    stopped,
    action: {
      stage: "notify",
      target: `delegated merge of ${slug} PR #${pr}`,
      record: "forge",
      cause: "needs-person",
      reason,
      evidence: { head },
      notice: hostMergeNeedNotice(
        slug,
        pr,
        url,
        reason,
        `unverified at head ${head}`,
      ),
    },
  };
}

/**
 * Replay a mismatch until the operator removes the stop, even if its first
 * notice was interrupted. Any repository's tick applies the stop and raises
 * the need: the originating repository's own names its pull request, and
 * any other's raises the host-level need, so a repository removed from the
 * machine or no longer owned by this host never leaves every merge waiting
 * with no stop and no notice.
 */
export function recoverMergeVerification(
  repository: string,
): { detail: string; action?: Action } | null {
  const pending = pendingMergeVerification();
  if (pending === null) return null;
  if (pending.stopped && hostStop() === null) {
    releaseMergeVerification(pending);
    return null;
  }
  const { slug, attempt, reason } = pending;
  const { pr: number, head, base } = attempt;
  const url = `https://github.com/${slug}/pull/${number}`;
  const own = slug.toLowerCase() === repository.toLowerCase();
  const mismatch =
    reason ??
    `PR #${number} admitted into ${JSON.stringify(base?.name)} at head ${head}. The dispatcher stopped before recording a verified merge answer.`;
  const { action, stopped } = own
    ? mergeVerificationNeed(slug, number, url, head, mismatch)
    : hostMergeVerificationNeed(slug, number, url, head, mismatch);
  if (!pending.stopped) recordMergeMismatch(slug, attempt, mismatch, stopped);
  return {
    detail: own
      ? action.reason
      : `Delegated merges wait for verification of ${url}`,
    action,
  };
}
