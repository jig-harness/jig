/**
 * Whether a work-batch may keep its working branch.
 *
 * A tracker integration closes every issue key a pull request's branch names
 * when the pull request merges (Linear's GitHub integration does), so a batch
 * whose branch names an issue outside the batch's `Closes` rows silently
 * closes that issue on merge. The branch may be kept only when every issue
 * key it names is one of the batch's rows.
 */
import {
  type IssueKeys,
  keysInBranch,
} from "../../../../../../plugin/shared/tracker/keys.ts";

export interface BranchCheck {
  /** The branch name as given. */
  branch: string;
  /** Every issue key the branch names, in the order written. */
  keys: string[];
  /** The keys among them that are not rows of the batch. */
  outside: string[];
  /** Whether the batch may keep the branch. */
  keep: boolean;
  reason: string;
}

/**
 * Check `branch` against the batch's `closes` rows, reading every key the
 * branch names (`keysInBranch`, under `pull_requests.branch_name`). One key
 * outside the rows refuses the branch, whatever else it names.
 */
export function checkHarnessBranch(
  branch: string,
  closes: readonly string[],
  keys: IssueKeys,
  pattern: string,
): BranchCheck {
  const rows = [...new Set(closes.map((k) => keys.normalize(k) ?? k))];
  const named = keysInBranch(branch, keys, pattern);
  const outside = named.filter((key) => !rows.includes(key));
  const found = { branch, keys: named, outside, keep: outside.length === 0 };
  if (named.length === 0)
    return {
      ...found,
      reason: `${branch} names no issue key, so merging it closes no issue outside the batch's rows.`,
    };
  if (found.keep)
    return {
      ...found,
      reason: `${branch} names only the batch's Closes rows (${named.join(", ")}).`,
    };
  return {
    ...found,
    reason: `${branch} names ${outside.join(", ")}, outside the batch's Closes rows (${rows.join(", ")}); a tracker integration closes every key in the branch name when the pull request merges. Switch to the name pr-plan branch prints for the batch, or stop and say why.`,
  };
}
