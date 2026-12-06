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
import { mergeNeedNotice } from "./notices.ts";
import type { Action } from "./types.ts";

function pausePath(): string {
  return join(jigHome(), "merge.pause");
}

export function pauseReason(): string | null {
  const local = readHostLocalFile(pausePath());
  if (!local.ok) return local.failure.reason;
  return local.value === null ? null : "host-local merge.pause is present";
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

/** Replay a mismatch until the operator removes the stop, even if its first notice was interrupted. */
export function recoverMergeVerification(
  repository: string,
): { detail: string; action?: Action } | null {
  const pending = pendingMergeVerification();
  if (pending === null) return null;
  if (pending.stopped && pauseReason() === null) {
    releaseMergeVerification(pending);
    return null;
  }
  const { slug, attempt, reason } = pending;
  const { pr: number, head, base } = attempt;
  const url = `https://github.com/${slug}/pull/${number}`;
  if (slug.toLowerCase() !== repository.toLowerCase())
    return { detail: `Delegated merges wait for verification of ${url}` };
  const mismatch =
    reason ??
    `PR #${number} admitted into ${JSON.stringify(base?.name)} at head ${head}. The dispatcher stopped before recording a verified merge answer.`;
  const { action, stopped } = mergeVerificationNeed(
    slug,
    number,
    url,
    head,
    mismatch,
  );
  if (!pending.stopped) recordMergeMismatch(slug, attempt, mismatch, stopped);
  return { detail: action.reason, action };
}
