/**
 * A delegated merge policy in shadow mode (`pull_requests.merge.mode:
 * shadow`): the stage admits as it would to merge, and where it would send
 * the merge it records what it would do instead. Nothing reaches the forge:
 * no merge, no outcome label, no merge journal entry, no pause file.
 */
import type {
  FailureClass,
  OutboundFailure,
} from "../../shared/outbound/failure.ts";
import { currentMs } from "../../shared/time.ts";
import type { MergeAdmission, MergeIdentity } from "./merge-policy.ts";
import type { MergeStageIo } from "./merge-stage-io.ts";
import { answerUnread } from "./merge-transport-app.ts";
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

/** The failure classes that say the call did not get an answer, not that the App or protection refused. */
const UNANSWERED: ReadonlySet<FailureClass> = new Set([
  "rate-limited",
  "local-contention",
  "unreachable",
  "too-costly",
  "server-fault",
]);

/** A shadow's record of an admitted pull request: `ok` is false when the App and protection checks did not read. */
export interface ShadowRecord {
  detail: string;
  ok: boolean;
  /** Why the checks did not read, for the tick's wait and notice policy. */
  failure?: OutboundFailure;
}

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
): Promise<ShadowRecord | null> {
  const expired = () =>
    now() - attempt.readStartedAt >= MERGE_EVIDENCE_MAX_AGE_MS;
  if (expired()) return null;
  const checked =
    identity === null
      ? null
      : await check(repo, identity, attempt.workflowChanges, bound);
  const { grant } = attempt;
  const would = `would merge PR #${attempt.pr} at ${grant.head} under class ${grant.className}`;
  // A failed read is kept however old the admission is: the system is not asked again this tick.
  if (checked !== null && !checked.ok && didNotRead(checked.failure)) {
    const { code, reason } = checked.failure;
    return {
      detail: `${would}, but the merge App and branch protection checks did not read (${code}): ${reason}`,
      ok: false,
      failure: checked.failure,
    };
  }
  if (expired()) return null;
  if (checked === null) return { detail: `${would}; ${NO_APP}`, ok: true };
  return {
    detail: checked.ok
      ? `${would}; the merge App passed eligibility and the protection checks found no bypass or required merge queue`
      : `${would}; the merge App or branch protection would refuse it: ${checked.failure.reason}`,
    ok: true,
  };
}

function didNotRead(failure: OutboundFailure): boolean {
  return UNANSWERED.has(failure.code) || answerUnread(failure);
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
