/**
 * A delegated merge policy in shadow mode (`pull_requests.merge.mode:
 * shadow`): the stage admits as it would to merge, and where it would send
 * the merge it records what it would do instead. Nothing reaches the forge:
 * no merge, no outcome label, no merge journal entry, no pause file.
 */
import { currentMs } from "../../shared/time.ts";
import type { MergeAdmission, MergeIdentity } from "./merge-policy.ts";
import type { MergeStageIo } from "./merge-stage-io.ts";
import { MERGE_EVIDENCE_MAX_AGE_MS } from "./merge-transport.ts";
import type { TickBound } from "./sources/bounded.ts";
import type { RecordRead, RepoTarget } from "./types.ts";

/** Where the merging stage records its verdicts for `slug`. */
export function mergeSource(slug: string): string {
  return `delegated merge at ${slug}`;
}

/** Where a shadow records them, so a reader tells them from a merge's. */
function shadowMergeSource(slug: string): string {
  return `shadow ${mergeSource(slug)}`;
}

export interface ShadowAttempt {
  pr: number;
  grant: MergeAdmission;
  workflowChanges: boolean;
  /** The start of the earliest read the admission used. */
  readStartedAt: number;
}

const NO_APP =
  "no merge App is configured, so its eligibility and branch protection were not checked";

/**
 * What an admitted pull request's merge would have done, or `null` when its
 * admission is older than a merge may send on, so the stage admits it again
 * as it would before a merge.
 */
export async function shadowVerdict(
  repo: RepoTarget,
  identity: MergeIdentity | null,
  attempt: ShadowAttempt,
  bound: TickBound,
  check: MergeStageIo["checkMergeAuthority"],
  now: () => number = currentMs,
): Promise<string | null> {
  const expired = () =>
    now() - attempt.readStartedAt >= MERGE_EVIDENCE_MAX_AGE_MS;
  if (expired()) return null;
  const authority =
    identity === null
      ? NO_APP
      : authorityText(
          await check(repo, identity, attempt.workflowChanges, bound),
        );
  if (expired()) return null;
  const { grant } = attempt;
  return `would merge PR #${attempt.pr} at ${grant.head} under class ${grant.className}; ${authority}`;
}

function authorityText(
  checked: Awaited<ReturnType<MergeStageIo["checkMergeAuthority"]>>,
): string {
  return checked.ok
    ? "the merge App and branch protection would allow it"
    : `the merge App or branch protection would refuse it: ${checked.failure.reason}`;
}

/** Mark the stage's records from index `from` on as a shadow's. */
export function markShadow(
  records: RecordRead[],
  from: number,
  slug: string,
): void {
  const source = mergeSource(slug);
  for (let i = from; i < records.length; i++) {
    const record = records[i];
    if (record?.source !== source) continue;
    records[i] = { ...record, source: shadowMergeSource(slug), shadow: true };
  }
}
