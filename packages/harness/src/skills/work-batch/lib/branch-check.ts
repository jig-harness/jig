/**
 * Whether a work-batch may keep the working branch its harness created.
 *
 * A tracker integration closes every issue key a pull request's branch names
 * when the pull request merges (Linear's GitHub integration does), so a batch
 * whose branch names an issue outside the batch's `Closes` rows silently
 * closes that issue on merge. The branch may be kept only when it names no
 * issue key or one of the batch's rows.
 */
import {
  type IssueKeys,
  keyFromBranch,
} from "../../../../../../plugin/shared/tracker/keys.ts";

export interface BranchCheck {
  /** The branch name as the harness created it. */
  branch: string;
  /** The issue key the branch names, or `null` when it names none. */
  key: string | null;
  /** Whether the batch may keep the branch. */
  keep: boolean;
  reason: string;
}

/**
 * Check `branch` against the batch's `closes` rows, reading the key the branch
 * names under the configured `pattern` (`pull_requests.branch_name`). A branch
 * that names no key, or a row of the batch, may be kept; one that names
 * another issue must be renamed to the name `pr-plan branch` prints, or the
 * batch stopped and says why.
 */
export function checkHarnessBranch(
  branch: string,
  closes: readonly string[],
  keys: IssueKeys,
  pattern: string,
): BranchCheck {
  const allowed = [...new Set(closes.map((k) => keys.normalize(k) ?? k))];
  const key = keyFromBranch(branch, keys, pattern);
  if (key === null)
    return {
      branch,
      key,
      keep: true,
      reason: `${branch} names no issue key, so merging it closes no issue outside the batch's rows.`,
    };
  if (allowed.includes(key))
    return {
      branch,
      key,
      keep: true,
      reason: `${branch} names ${key}, one of the batch's Closes rows.`,
    };
  const rows = allowed.length === 0 ? "none" : allowed.join(", ");
  return {
    branch,
    key,
    keep: false,
    reason: `${branch} names ${key}, which is not one of the batch's Closes rows (${rows}); the tracker integration closes ${key} when the pull request merges. Switch to the name pr-plan branch prints for the batch, or stop and say why.`,
  };
}
