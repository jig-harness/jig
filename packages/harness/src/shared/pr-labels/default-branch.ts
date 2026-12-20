/**
 * `dispatch.labels` as every writer of the pull request state labels reads
 * it: from the repository's configuration file on the forge, never from a
 * checkout's copy. For a pull request it is the branch that pull request
 * merges into (`pullPolicyBranch`), so a drive and a follow-up of work
 * landing on a base other than the default branch write under that base's
 * prefix, and a pull request that changes the prefix never labels itself
 * under its own; with no pull request named, the default branch's. Each
 * forge call runs under `ghCall`'s deadline.
 */
import type { Outcome } from "../../../../../plugin/shared/outcome.ts";
import { failed, ok } from "../../../../../plugin/shared/outcome.ts";
import type { LabelConfig } from "../../../../../plugin/shared/pr-labels/projection.ts";
import {
  branchConfig,
  pullPolicyBranch,
  repoTarget,
} from "../drive/default-branch.ts";
import { readLocalSection } from "../pickup/dispatch-section.ts";

/** The repository's `owner/name`, and its `dispatch.labels` from its policy branch. */
export interface RepositoryLabels {
  slug: string;
  config: LabelConfig;
}

/**
 * The labels setting of the repository the checkout at `path` belongs to,
 * or of the one `slug` names, as the branch pull request `pr` merges into
 * holds it (the default branch when no pull request is named); why it does
 * not read otherwise.
 */
export async function baseBranchLabels(
  path: string,
  { slug, pr }: { slug?: string; pr?: number } = {},
): Promise<Outcome<RepositoryLabels, "unreadable">> {
  const target = await repoTarget(path, slug);
  if (!target.ok) return target;
  const repo = target.value;
  const policy =
    pr === undefined
      ? ok({ branch: repo.defaultBranch })
      : await pullPolicyBranch(repo, pr);
  if (!policy.ok) return policy;
  const branch = policy.value.branch;
  const file = await branchConfig(repo, branch);
  if (!file.ok) return file;
  const where = `${repo.slug}@${branch}:.config/jig.yaml`;
  const read = readLocalSection(file.value, where);
  if (!read.ok)
    return failed(
      "unreadable",
      `${where}: ${read.failure.reason}`,
      read.failure.cause,
    );
  return ok({ slug: repo.slug, config: read.value.section.labels });
}
