/** Final content and lifecycle checks shared by both coordinated removal paths. */
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";
import type { Archived, LegacyPolicy } from "../legacy-archive.ts";
import {
  preserveLegacyContent,
  preservedVerifiedContent,
  reconcileVerifiedContent,
  type WorktreeContentPolicy,
} from "./worktree-proof.ts";
import {
  changedVerifiedFile,
  verificationResults,
} from "./worktree-verified.ts";
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import type { Collected } from "./worktree-guard.ts";

const ARCHIVE_LIMIT_MS = 5 * 60_000;

function confirmFiles(
  worktree: string,
  content: WorktreeContentPolicy,
  check: "contents" | "versions",
): Outcome<undefined, "changed"> {
  const verification = content.verifiedFiles;
  if (verification === undefined) return ok(undefined);
  const changed = changedVerifiedFile(worktree, verification.evidence, check);
  if (changed === undefined) return ok(undefined);
  verification.changed = changed;
  return failed(
    "changed",
    `kept: verified file ${changed.path} changed after verification`,
  );
}

export function withVerificationFailure(
  collected: Collected,
  content: WorktreeContentPolicy,
): Collected {
  const verification = content.verifiedFiles;
  if (verification?.changed === undefined) return collected;
  return {
    ...collected,
    details: {
      ...(isMapping(collected.details) ? collected.details : {}),
      verifiedFiles: verificationResults(
        verification.evidence,
        verification.changed,
      ),
    },
  };
}

/**
 * Check the runtime and worktree before and after the archive, since it can
 * take minutes. Rehash verified files before the final runtime check, then
 * compare their object versions after taking the head hold.
 *
 * Verified content is preserved rather than removed: no mechanism excludes
 * writers from the worktree through the removal, so a write landing after the
 * last check would be lost. An ignored listing taken now may also name a
 * verified file no check judged, which the earlier evidence cannot authorize
 * disposing of.
 */
export async function admitAfterHook(
  worktree: string,
  legacy: LegacyPolicy | undefined,
  checks: (final: boolean) => Promise<Outcome<undefined, string>>,
  archived: (written: Archived | null) => void,
  content: WorktreeContentPolicy,
  processOwned = false,
): Promise<Outcome<undefined, string>> {
  const retained = preservedVerifiedContent(content);
  if (retained !== undefined)
    return failed(
      "changed",
      `kept: verified file ${retained.path} is preserved because a removal cannot exclude writers`,
    );
  const reconciled = await reconcileVerifiedContent(worktree, content);
  if (!reconciled.ok) return reconciled;
  const before = await checks(false);
  if (!before.ok) return before;
  const unchanged = confirmFiles(worktree, content, "versions");
  if (!unchanged.ok) return unchanged;
  const preserved = await preserveLegacyContent(
    worktree,
    legacy,
    currentMs() + ARCHIVE_LIMIT_MS,
    content,
    processOwned,
  );
  if (!preserved.ok) return preserved;
  archived(preserved.value);
  const rehashed = confirmFiles(worktree, content, "contents");
  if (!rehashed.ok) return rehashed;
  const after = await checks(true);
  if (!after.ok) return after;
  return confirmFiles(worktree, content, "versions");
}
