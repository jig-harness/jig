/**
 * Evidence gathering for the drive-status decision: reviewer identity, the
 * check-run/commit-status reduction behind the CI verdict, the reviewer's own
 * reviewed-SHA marker, and the work enumerators (threads + summary findings).
 * `evaluate.ts` owns the decision; this module owns the witnesses.
 */

import {
  failed,
  ok,
  type Outcome,
} from "../../../../../../../plugin/shared/outcome.ts";
import { forgeReadClass, type ForgeReadCode } from "../forge-read.ts";
import { liveHeldChecks } from "../held-checks.ts";
import {
  isReviewerLogin,
  reviewedShaMarker,
  reviewerApp,
  reviewerCheckPattern,
  reviewerExpected,
  skipNoticeMarker,
  stickyMarker,
} from "../../../../../../../plugin/shared/drive/overlay.ts";
import { checkPattern } from "../merge-ready.ts";
import {
  listingCutShort,
  type ListingCutShort,
  type PagedRead,
  slurpCheckRuns,
  slurpPages,
} from "../paged-read.ts";
import {
  type CheckRun,
  checkRunOf,
  parsePages,
} from "./commit-observations.ts";
export type { CheckRun } from "./commit-observations.ts";
import { ghCall } from "../../../../../../../plugin/shared/drive/proc.ts";
import { runListUnresolvedThreads } from "../rrc-scripts.ts";
import {
  type FailedRun,
  failedRunsOf,
  PASSING_CONCLUSIONS,
  rerunningSuites,
  unreplacedRerunJobs,
  type WithoutSupersededOptions,
  type WorkflowRun,
  withoutSuperseded,
  workflowRunsBehind,
} from "./workflow-runs.ts";
import { skipPreservedOptions } from "../skip-evidence.ts";
import { type ReviewerSticky, reviewerStickyIn } from "./reviewer-sticky.ts";
export type { ReviewerSticky } from "./reviewer-sticky.ts";
import {
  checkRunCompletionFrom,
  completedStatusNames,
  nonSkippedRunsOf,
  pendingCheckRunNamesFrom,
  pendingStatusNames,
  unsettledStatusNames,
} from "./check-completion.ts";
import {
  type CommitStatus,
  combinedStatuses,
  type FailingStatus,
  failingStatus,
  isAbortedStatus,
  isFailingStatus,
} from "../../../../shared/ci-status.ts";

// ── Reviewer identity ────────────────────────────────────────────────────────
// Identify the posting reviewer by its GitHub APP SLUG, not by check-run name.
// The name is decoration and there are decoys: this repo carries a permanently
// dormant `AI review` arm owned by github-actions (its `if:` gate is off, so it
// reports SKIPPED forever) whose name matches every reasonable reviewer-name
// pattern. The app slug distinguishes the identity that actually posts findings
// from every reviewer-SHAPED check that does not.
//
// The slug is the consumer's value (`review.reviewer_app`, or the
// `DRIVE_PR_REVIEWER_APP` override; see `shared/drive/overlay.ts`). A repository that
// names none falls back to the check name alone, and to `review.bots` for the
// sticky comment's author: weaker, because a decoy arm with a reviewer-shaped
// name is then indistinguishable, which is why naming the app is recommended.

// Which of that app's checks is the finding-posting one. The app slug alone is
// not an identity: an app may publish several checks on a SHA, and a sibling's
// verdict must not stand in for the reviewer's. Matched as a case-insensitive
// regex so a parenthesised arm suffix such as "(shadow)" is tolerated.
//
// ANCHORED, and the tolerated suffix is only a parenthesised arm. Unanchored,
// the pattern is a substring match: a sibling named "AI review telemetry" from
// the same app matches, and since the reduction below takes the newest matching
// run, that sibling's success can attest a review the posting check never
// performed. The whole point of binding (app, name) is lost if the name half
// matches the siblings it exists to exclude.
const REVIEWER_CHECK_RAW = reviewerCheckPattern();

export const REVIEWER_CHECK = checkPattern(REVIEWER_CHECK_RAW);

// The reviewer stamps the SHA it reviewed into its own sticky comment. That is
// a second, independent witness to the check-run: measured live, the marker
// still named the PREVIOUS commit while the aggregate checks view read settled.
export const SHA_MARKER = reviewedShaMarker();
// Which of the reviewer's comments is the sticky. The reviewer also posts
// inline comments and may post auxiliary ones; any of those quoting or carrying
// a SHA marker would otherwise override the real witness.
const STICKY_MARKER = stickyMarker();

export type { CommitStatus, FailingStatus };

/** A head's check runs, or `null` with how the listing was cut short. */
export interface CheckRunListing {
  runs: CheckRun[] | null;
  cutShort: ListingCutShort | null;
}

/**
 * Every check-run on `sha`, preserving a deadline or page-bound failure for
 * the status decision instead of reducing it to an unreadable listing.
 */
export async function checkRunListing(
  owner: string,
  repo: string,
  sha: string,
  read: PagedRead = "fresh",
): Promise<CheckRunListing> {
  const result = await slurpCheckRuns(owner, repo, sha, read);
  if (result.code !== 0)
    return { runs: null, cutShort: listingCutShort(sha, result) };
  const pages = parsePages(result.stdout);
  if (pages === null) return { runs: null, cutShort: null };
  return {
    runs: pages.flatMap((page) =>
      (
        ((page as { check_runs?: unknown[] } | null)?.check_runs ??
          []) as Array<Record<string, unknown>>
      ).map(checkRunOf),
    ),
    cutShort: null,
  };
}

/** `checkRunListing`'s runs alone, for callers that do not need the cause. */
export async function checkRunsFor(
  owner: string,
  repo: string,
  sha: string,
  read: PagedRead = "fresh",
): Promise<CheckRun[] | null> {
  return (await checkRunListing(owner, repo, sha, read)).runs;
}

/** Every page of a commit's `statuses` listing; `null` when unreadable. */
async function statusPages(
  owner: string,
  repo: string,
  sha: string,
): Promise<unknown[] | null> {
  const r = await slurpPages(
    `repos/${owner}/${repo}/commits/${sha}/statuses?per_page=100`,
    "fresh",
    { stderr: "ignore" },
  );
  return r.code === 0 ? parsePages(r.stdout) : null;
}
/**
 * Paginated for the same reason the check-runs query is: a commit can carry
 * more than one page of legacy status contexts, and reading only the first
 * drops the rest from the verdict entirely — a failing or pending context on
 * page 2 leaves `ci: green` and announce-merge-ready then tells a human every
 * non-reviewer check succeeded over one nobody looked at.
 *
 * A failed query stays distinguishable from an empty result (`null` vs `[]`):
 * `[]` is the "no legacy statuses, therefore clean" answer — exactly the
 * fail-open the caller's unknown-verdict branch exists to prevent.
 */
export async function commitStatusesFor(
  owner: string,
  repo: string,
  sha: string,
  read: PagedRead = "fresh",
): Promise<CommitStatus[] | null> {
  const statuses = await readCommitStatuses(owner, repo, sha, read);
  return statuses.ok ? statuses.value : null;
}

/** `commitStatusesFor`'s statuses, or how the read failed, for a caller that reports why. */
export async function readCommitStatuses(
  owner: string,
  repo: string,
  sha: string,
  read: PagedRead = "fresh",
): Promise<Outcome<CommitStatus[], ForgeReadCode>> {
  const r = await slurpPages(
    `repos/${owner}/${repo}/commits/${sha}/status?per_page=100`,
    read,
    { stderr: "pipe" },
  );
  if (r.code !== 0)
    return failed(
      forgeReadClass(r),
      `gh api commit status exited ${r.code}: ${(r.stderrTail || r.stderr).trim().slice(-500)}`,
    );
  const statuses = combinedStatuses(r.stdout);
  return statuses === null
    ? failed("malformed", "the commit statuses have an invalid shape")
    : ok(statuses);
}

/**
 * Does the head carry any CI evidence besides the reviewer's own? A head
 * certified on the overall verdict alone needs it: with nothing registered
 * yet, that verdict reads green. The combined-status read carries no
 * publisher, so where a reviewer is expected a status whose context reads as
 * the reviewer's check is never counted, whoever published it: a missed
 * independent status only keeps the head waiting, where a counted reviewer
 * status would certify it. With no reviewer named, every status counts.
 */
export function hasNonReviewerCi(
  runs: readonly CheckRun[],
  statuses: readonly CommitStatus[],
): boolean {
  return (
    statuses.some(
      (status) => !reviewerExpected() || !REVIEWER_CHECK.test(status.context),
    ) || runs.some((run) => !isReviewerCheck(run))
  );
}

const appIds = new Map<string, number | null>();

/** The app slug behind a bot account's login; `""` for any other login. */
function botSlug(login: string): string {
  return login.endsWith("[bot]") ? login.slice(0, -5) : "";
}

/** The id of the GitHub App whose bot account is `login`, or `null`. */
async function appIdOfBot(login: string): Promise<number | null> {
  const slug = botSlug(login);
  if (slug === "") return null;
  const known = appIds.get(slug);
  if (known !== undefined) return known;
  const r = await ghCall(
    ["api", `apps/${encodeURIComponent(slug)}`, "-q", ".id"],
    { stderr: "ignore" },
  );
  const id = Number(r.stdout.trim());
  const appId = r.code === 0 && Number.isSafeInteger(id) && id > 0 ? id : null;
  // A failed read is not cached: it is not evidence the app does not exist.
  if (r.code === 0) appIds.set(slug, appId);
  return appId;
}

/**
 * Most bot publishers whose app is looked up for one read. Each lookup is a
 * sequential GitHub call, and `drive-state.ts set-verified`'s whole-process
 * deadline (`finalVerifyTimeoutSeconds`) counts them; more publishers than
 * this fail the read closed rather than outrun that deadline.
 */
export const MAX_STATUS_PUBLISHERS = 4;

/**
 * The newest status of each `contexts` entry from each publisher on `sha`,
 * with the GitHub App that published it, for a required check pinned to an
 * app. State and publisher come from the same status record, so a pinned
 * requirement is judged on that app's own newest status and never on another
 * publisher's state. Contexts compare case-insensitively, as GitHub's status
 * contexts do. `null` when the list cannot be read or names more than
 * `MAX_STATUS_PUBLISHERS` unresolved publishers; a status whose publisher is
 * not an app, or whose app cannot be resolved, carries `appId: null` and so
 * meets no pin.
 */
async function statusesByPublisher(
  owner: string,
  repo: string,
  sha: string,
  contexts: readonly string[],
): Promise<(CommitStatus & { appId: number | null })[] | null> {
  const wanted = new Set(contexts.map((context) => context.toLowerCase()));
  const pages = await statusPages(owner, repo, sha);
  if (pages === null) return null;
  const newest = new Map<
    string,
    { id: number; creator: string; status: CommitStatus }
  >();
  for (const page of pages) {
    if (!Array.isArray(page)) return null;
    for (const raw of page as Array<Record<string, unknown> | null>) {
      const context = raw?.context;
      const id = raw?.id;
      const state = raw?.state;
      if (
        typeof context !== "string" ||
        typeof id !== "number" ||
        typeof state !== "string"
      )
        return null;
      if (!wanted.has(context.toLowerCase())) continue;
      const creator = raw?.creator as Record<string, unknown> | null;
      const login =
        creator?.type === "Bot" && typeof creator.login === "string"
          ? creator.login
          : "";
      const key = `${context.toLowerCase()}\n${login}`;
      const known = newest.get(key);
      if (known === undefined || id > known.id)
        newest.set(key, {
          id,
          creator: login,
          status: {
            context,
            state,
            description:
              typeof raw?.description === "string" ? raw.description : null,
            targetUrl:
              typeof raw?.target_url === "string" ? raw.target_url : null,
          },
        });
    }
  }
  const unresolved = new Set(
    [...newest.values()]
      .map((entry) => entry.creator)
      .filter((login) => login !== "" && !appIds.has(botSlug(login))),
  );
  if (unresolved.size > MAX_STATUS_PUBLISHERS) return null;
  // One lookup per publisher, failures included: `appIdOfBot` does not cache
  // a failed read, and one publisher may own many required contexts.
  const resolved = new Map<string, number | null>();
  for (const login of new Set(
    [...newest.values()].map((entry) => entry.creator),
  ))
    resolved.set(login, await appIdOfBot(login));
  return [...newest.values()].map((entry) => ({
    ...entry.status,
    appId: resolved.get(entry.creator) ?? null,
  }));
}

/**
 * Is this check-run the posting reviewer's own check? Never, where the
 * repository names no reviewer: a reviewer-shaped check is then an ordinary
 * check, counted in the CI verdict like any other.
 */
export function isReviewerCheck(run: CheckRun): boolean {
  if (!reviewerExpected()) return false;
  const app = reviewerApp();
  return (app === "" || run.app === app) && REVIEWER_CHECK.test(run.name);
}

/**
 * The newest run per (app, name) pair. One SHA carries MULTIPLE check-runs
 * under the same name whenever a job was re-run or a first attempt was
 * cancelled — measured on this skill's own PR, where `Parse
 * ops-followups block` had a `cancelled` attempt alongside the `success` that
 * superseded it. Reducing to the newest per name matters in both directions:
 * keeping the stale one marks CI failing forever (so announce-merge-ready
 * could never fire), and picking the wrong one for the REVIEWER would judge
 * convergence against a superseded review.
 *
 * Ordered by `id`, NOT by `started_at`. A rerun that is still QUEUED has no
 * `started_at` at all; normalising that to an empty string sorts the new
 * attempt BEFORE the completed one it supersedes, so "latest" picks the stale
 * success — which for the reviewer means declaring CONVERGED while a fresh
 * review is pending. Check-run ids are monotonic per attempt, so a rerun
 * always has the higher one whether or not it has started. (GitHub also
 * returns check-runs newest-FIRST, so trusting the API's order inverts it
 * silently — another reason the ordering is explicit.)
 *
 * Grouped by (app, name), not name alone: two GitHub Apps may publish checks
 * under the same display name, and collapsing those would let one app's newer
 * success discard the other's pending or failing verdict.
 */
function latestPerName(runs: CheckRun[]): CheckRun[] {
  const byKey = new Map<string, CheckRun>();
  for (const run of runs) {
    const key = JSON.stringify([run.app, run.name]);
    const prev = byKey.get(key);
    if (!prev || run.id >= prev.id) byKey.set(key, run);
  }
  // Groups ordered by (app, name), matching the jq `group_by` the bash
  // implementation reduced with — the joined names in the CI verdict keep the
  // same, deterministic order.
  return [...byKey.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, run]) => run);
}

/** The reviewer's own newest matching check-run on this head, if any. */
export function reviewerRun(runs: CheckRun[]): CheckRun | null {
  const candidates = runs.filter(isReviewerCheck).sort((x, y) => x.id - y.id);
  return candidates.at(-1) ?? null;
}

interface CheckReading {
  selected: CheckRun[];
  failing: CheckRun[];
  pending: CheckRun[];
  /** Nothing is known about these: see `lib/status/workflow-runs.ts`. */
  cancelled: CheckRun[];
}

/**
 * Every non-reviewer check reduced to what it says, from the check runs and the
 * workflow runs behind them. A cancelled run another run replaced is gone. Of
 * the rest, the newest per (app, name) speaks, except where that newest is an
 * absence of evidence. A failure or a live job under the same name then speaks
 * through it. An older pass never does: a cancelled run beside an older green
 * is what a CI hold's held run looks like, and it must stay unknown. Nor does a
 * newer skip answer it, since a job that skipped looked at nothing.
 */
function readChecks(
  runs: CheckRun[],
  workflowRuns: readonly WorkflowRun[] | null,
  suppressedIds: ReadonlySet<number> = new Set(),
  supersededOpts?: WithoutSupersededOptions,
): CheckReading {
  const own = runs.filter((r) => !isReviewerCheck(r));
  const counted = withoutSuperseded(own, workflowRuns, supersededOpts);
  const absent = (r: CheckRun) => r.conclusion === "cancelled";
  const rerunning = rerunningSuites(workflowRuns);
  const cancelledSuites = new Set(
    (workflowRuns ?? [])
      .filter((w) => w.conclusion === "cancelled")
      .map((w) => w.checkSuiteId),
  );
  const pending = (r: CheckRun) =>
    r.status !== "completed" ||
    r.conclusion === null ||
    (rerunning.has(r.suiteId ?? -1) && !PASSING_CONCLUSIONS.has(r.conclusion));
  const failing = (r: CheckRun) =>
    !pending(r) && !absent(r) && !PASSING_CONCLUSIONS.has(r.conclusion ?? "");
  const reading = latestPerName(counted).map((newest) => {
    const ran = nonSkippedRunsOf(counted, newest);
    const lastRan = ran.at(-1);
    if (lastRan === undefined) return newest;
    // A newer skip looked at nothing, so it never answers a live job, and it
    // answers a failure only outside a cancelled suite; elsewhere the newest
    // check speaks.
    if (!absent(lastRan))
      return newest.conclusion === "skipped" &&
        (pending(lastRan) ||
          (cancelledSuites.has(lastRan.suiteId ?? -1) && failing(lastRan)))
        ? lastRan
        : newest;
    const evidence = ran.filter((r) => !absent(r)).at(-1);
    return evidence !== undefined && (failing(evidence) || pending(evidence))
      ? evidence
      : lastRan;
  });
  // Suppression happens only after this reading has established replacement
  // and rerun evidence. Removing a held failure from `runs` first can make a
  // second reduction resurrect its predecessors, or hide an independent
  // outstanding rerun that the original reduction retained.
  const visible = reading.filter((run) => !suppressedIds.has(run.id));
  return {
    selected: visible,
    failing: visible.filter(failing),
    pending: [
      ...new Set([
        ...visible.filter(pending),
        ...unreplacedRerunJobs(counted, workflowRuns).filter(
          (run) => !suppressedIds.has(run.id),
        ),
      ]),
    ],
    cancelled: visible.filter(absent),
  };
}

/**
 * Every non-reviewer verdict, reduced to one string — used for
 * merge-readiness, NEVER for convergence: an unrelated failing test suite is a
 * normal mid-review state and says nothing about whether the reviewer posted.
 *
 * The reviewer's own check is excluded, but NOT everything its app publishes:
 * the app can emit siblings (a coverage-telemetry check, say) — the reviewer
 * identity is (app, name), so excluding the whole app drops those siblings
 * from the verdict entirely and a pending or failing one reads as green.
 *
 * A run that is `completed` with a NULL conclusion is an indeterminate result,
 * not a pass — grouped with pending, which is the conservative bucket
 * (announce-merge-ready requires exactly `green`).
 *
 * `cancelled:` is an absence of evidence, waited for and never green: a
 * cancelled check run, or a commit status in state `error` whose description
 * says the build was aborted (`isAbortedStatus`). It ranks
 * below `failing:` so a real failure is not hidden behind one, and below
 * `pending:` because a job still running may yet replace it.
 */
export function ciVerdictOf(
  runs: CheckRun[],
  statuses: CommitStatus[] | null,
  runsUnreadable: boolean,
  head: string,
  workflowRuns: readonly WorkflowRun[] | null = null,
  suppressedIds: ReadonlySet<number> = new Set(),
  supersededOpts?: WithoutSupersededOptions,
): string {
  if (runsUnreadable) {
    // An empty stand-in for an unread set is not evidence of a clean one — the
    // substitution exists only so a conflicting head can still reach
    // PR_CONFLICTING, never to manufacture a green verdict from a failed query.
    return `unknown: could not read check-runs for ${head}`;
  }
  const reading = readChecks(runs, workflowRuns, suppressedIds, supersededOpts);
  const namesOf = (list: CheckRun[]) => list.map((r) => r.name).join(", ");
  const failingChecks = namesOf(reading.failing);
  const pendingChecks = namesOf(reading.pending);
  if (statuses === null) {
    return `unknown: could not read commit statuses for ${head}`;
  }
  const failingStatuses = statuses
    .filter(isFailingStatus)
    .map((s) => s.context)
    .join(", ");
  // `pending` is excluded from the FAILING set, so it has to be picked up here
  // or a still-running legacy status context lands in neither bucket and the
  // verdict reads green while CI is mid-flight.
  const pendingStatuses = statuses
    .filter((s) => s.state === "pending")
    .map((s) => s.context)
    .join(", ");
  const joined = (a: string, b: string): string =>
    `${a}${a !== "" && b !== "" ? "; " : ""}${b}`;
  if (failingChecks !== "" || failingStatuses !== "") {
    return `failing: ${joined(failingChecks, failingStatuses)}`;
  }
  if (pendingChecks !== "" || pendingStatuses !== "") {
    return `pending: ${joined(pendingChecks, pendingStatuses)}`;
  }
  // A status whose build was aborted is cancelled as a check run is.
  const cancelledStatuses = statuses
    .filter(isAbortedStatus)
    .map((s) => s.context)
    .join(", ");
  if (reading.cancelled.length > 0 || cancelledStatuses !== "") {
    return `cancelled: ${joined(namesOf(reading.cancelled), cancelledStatuses)}`;
  }
  return "green";
}

/**
 * The failing names sourced from CHECK-RUNS only — never legacy commit
 * statuses. This is the subset `completedRequiredCi` (ci-hold.ts) actually
 * establishes freshness for: that predicate reads `CheckRunLite[]` alone and
 * has no notion of a commit status at all, so the freshness ambiguity
 * `finalCi.code === 4` encodes (a required check-run whose watermark/timing
 * could not be confirmed fresh) can only ever apply to a name in THIS array. A
 * caller deciding whether a required-named failure is merely "possibly stale" —
 * rather than a real, actionable failure — must intersect against this set, not
 * `failingNames`'s merged one: a legacy commit-status context happening to
 * share a required check's name carries no such ambiguity and is fresh evidence
 * regardless of `finalCi.code`.
 *
 * `null` mirrors `failingNames`'s own `runsUnreadable` case: the query
 * failed, so there is nothing to enumerate.
 */
export function failingCheckRunNames(
  runs: CheckRun[],
  runsUnreadable: boolean,
  workflowRuns: readonly WorkflowRun[] | null = null,
  suppressedIds: ReadonlySet<number> = new Set(),
  supersededOpts?: WithoutSupersededOptions,
): string[] | null {
  if (runsUnreadable) return null;
  return readChecks(
    runs,
    workflowRuns,
    suppressedIds,
    supersededOpts,
  ).failing.map((r) => r.name);
}

/**
 * The workflow runs behind the failing check-runs: the runs a repair pass is
 * told to re-run, rather than any other run on the head. `null` when the
 * workflow runs could not be read.
 */
export function failingRunsOf(
  runs: CheckRun[],
  workflowRuns: readonly WorkflowRun[] | null,
  suppressedIds: ReadonlySet<number> = new Set(),
  supersededOpts?: WithoutSupersededOptions,
): FailedRun[] | null {
  return failedRunsOf(
    readChecks(runs, workflowRuns, suppressedIds, supersededOpts).failing,
    workflowRuns,
  );
}

/**
 * The failing names sourced from legacy COMMIT STATUSES only — never
 * check-runs. The complement of `failingCheckRunNames`, and needed for the same
 * reason: a caller that must tell whether a required-named failure is ONLY a
 * possibly-stale check-run, or ALSO a fresh, unambiguous commit-status failure
 * sharing that name, cannot answer that from `failingNames`'s merged,
 * provenance-free output — a name-only membership test there cannot distinguish
 * "this occurrence came from the check-run list" from "this occurrence came
 * from the status list", so a required check failing in BOTH sources under one
 * name reads as wholly check-run-sourced (measured with `failingCheckNames:
 * ['Schema gate', 'Schema gate']` from one failing check-run plus one failing
 * legacy status, both named `Schema gate`;
 * `failingCheckRunNames.includes('Schema gate')` was true, so EVERY merged
 * entry — including the status-sourced one — satisfied `drive.ts`'s
 * `staleRequiredFailure` predicate, which then deferred a fresh, actionable
 * legacy-status failure to the witness wait instead of dispatching CI repair).
 *
 * `null` mirrors `failingNames`'s own `statuses === null` case: the query
 * failed, so there is nothing to enumerate.
 */
export function failingStatusNames(
  statuses: CommitStatus[] | null,
): string[] | null {
  if (statuses === null) return null;
  return statuses.filter(isFailingStatus).map((s) => s.context);
}

/**
 * The failing commit statuses with the page each links to, for a CI-repair
 * pass: a CI service that posts statuses has no workflow run to name, so its
 * status's URL is what leads to the failed build's log (`ci.log_command`).
 * `null` when the statuses could not be read.
 */
export function failingStatusesOf(
  statuses: CommitStatus[] | null,
): FailingStatus[] | null {
  if (statuses === null) return null;
  return statuses.filter(isFailingStatus).map(failingStatus);
}

/**
 * The individual failing check-run and commit-status names, unparsed — the
 * structured counterpart to `ciVerdictOf`'s rendered string. A caller that
 * needs to test one of these names for exact membership (the required checks,
 * say) must use this rather than re-splitting `ciVerdictOf`'s output on
 * `,`/`;`: a name that itself contains either delimiter cannot round-trip
 * through that split — e.g. a non-required check literally named `Schema gate,
 * shard 1` would split into `['Schema gate', 'shard 1']` and falsely satisfy an
 * exact-match check against the required `Schema gate`.
 *
 * This MERGES check-run and commit-status names, and deliberately carries no
 * provenance of which source a given name came from — a caller that needs to
 * know that (the staleness exemption in drive.ts) reads
 * `failingCheckRunNames` and `failingStatusNames` instead, never this
 * one.
 *
 * Reads the same `readChecks` as `ciVerdictOf`, so a cancelled check is in
 * neither. `null` mirrors its two `unknown:` cases: the query failed, so there
 * is nothing to enumerate.
 */
export function failingNames(
  runs: CheckRun[],
  statuses: CommitStatus[] | null,
  runsUnreadable: boolean,
  workflowRuns: readonly WorkflowRun[] | null = null,
  suppressedIds: ReadonlySet<number> = new Set(),
  supersededOpts?: WithoutSupersededOptions,
): string[] | null {
  if (runsUnreadable || statuses === null) return null;
  const failingChecks =
    failingCheckRunNames(
      runs,
      runsUnreadable,
      workflowRuns,
      suppressedIds,
      supersededOpts,
    ) ?? [];
  const failingStatuses = failingStatusNames(statuses) ?? [];
  return [...failingChecks, ...failingStatuses];
}

/** The CI fields of a status report. */
export interface CiReport {
  ci: string;
  /**
   * The structured counterpart to `ci` — the individual failing check-run and
   * commit-status names, unparsed. A consumer that needs to test one of these
   * names for exact membership in a known set must read this field rather than
   * re-splitting `ci` on `,`/`;`, which cannot round-trip a name that itself
   * contains either delimiter. `null` mirrors `ci`'s own `unknown:` cases.
   */
  failingCheckNames: string[] | null;
  /**
   * The check-run-only subset of `failingCheckNames` — never legacy commit
   * statuses. A consumer deciding whether a required-named failure is merely
   * "possibly stale" (unconfirmed check-run freshness, `finalCi.code === 4`)
   * must intersect against THIS field, not `failingCheckNames`: the freshness
   * ambiguity only ever applies to a check-run, never to a commit status.
   * `null` mirrors `failingCheckNames`'s own `runsUnreadable` case.
   */
  failingCheckRunNames: string[] | null;
  /**
   * The legacy-commit-status-only complement of `failingCheckRunNames` — the
   * two together partition `failingCheckNames`'s merged, provenance-free output
   * back by source. A consumer exempting a required-named failure as "possibly
   * stale" must also confirm the SAME name is absent from here:
   * `failingCheckRunNames.includes(name)` alone cannot tell a purely
   * check-run-sourced failure from one that ALSO has a fresh, unambiguous
   * commit-status occurrence sharing that name. `null` mirrors
   * `failingCheckNames`'s own `statuses === null` case.
   */
  failingStatusNames: string[] | null;
  /** Non-reviewer check-run names still queued, running or rerunning; `null` when unread. */
  pendingCheckRunNames: string[] | null;
  /** Legacy commit-status contexts in state `pending`; `null` when unread. */
  pendingStatusNames: string[] | null;
  /** Non-reviewer check-run names that are pending, rerunning, cancelled, or skip-only; `null` when unread. */
  unsettledCheckRunNames: string[] | null;
  /** Legacy commit-status contexts that are pending or aborted; `null` when unread. */
  unsettledStatusNames: string[] | null;
  /** Non-reviewer check-run names whose every publisher completed (not pending, cancelled or skip-only); `null` when unread. */
  completedCheckRunNames: string[] | null;
  /** Legacy commit-status contexts that completed (success or failure, neither pending nor aborted); `null` when unread. */
  completedStatusNames: string[] | null;
  /** The workflow runs behind the failing check-runs: `failingRunsOf`. */
  failingRuns: FailedRun[] | null;
  /** The failing commit statuses and their URLs: `failingStatusesOf`. */
  failingStatuses?: FailingStatus[] | null;
}

/**
 * Read the rest of the CI evidence for `runs` and reduce it to a report.
 *
 * An unreadable status API is UNKNOWN, never an empty (therefore clean) set: a
 * timeout or a 403 reading as "no legacy statuses exist" would let
 * announce-merge-ready post that every non-reviewer check is green over a
 * status context nobody could see.
 */
export async function ciReportFor(
  owner: string,
  repo: string,
  head: string,
  runs: CheckRun[],
  runsUnreadable: boolean,
  pr?: string,
): Promise<CiReport> {
  const statuses = await commitStatusesFor(owner, repo, head, "observed");
  const workflowRuns = await workflowRunsBehind(
    owner,
    repo,
    head,
    runs,
    "observed",
  );
  const ownRuns = runs.filter((r) => !isReviewerCheck(r));
  const supersededOpts = runsUnreadable
    ? undefined
    : await skipPreservedOptions(ownRuns, workflowRuns, {
        owner,
        repo,
        ...(pr === undefined ? {} : { pr }),
        head,
      });
  const held = pr === undefined ? [] : await liveHeldChecks(pr);
  const reduced = readChecks(runs, workflowRuns, new Set(), supersededOpts);
  const heldRuns = reduced.failing.filter((r) => held.includes(r.name));
  // The held check is suppressed from the already-reduced reading only, so its
  // predecessors stay superseded and unrelated pending reruns stay visible.
  const heldIds = new Set(heldRuns.map((run) => run.id));
  const preservedVerdict = ciVerdictOf(
    runs,
    statuses,
    runsUnreadable,
    head,
    workflowRuns,
    heldIds,
    supersededOpts,
  );
  // A later attempt in the held run's own group still answers the hold. It is
  // read separately and used only when the preserved reading found no
  // independent evidence.
  const heldThrough = new Map(
    heldRuns.map((run) => [JSON.stringify([run.app, run.name]), run.id]),
  );
  const retainedIds = new Set(
    withoutSuperseded(ownRuns, workflowRuns, supersededOpts).map(
      (run) => run.id,
    ),
  );
  // Every unreplaced witness is retained: a newer skipped check cannot replace
  // a passing one's workflow evidence, and re-reducing only selected runs would
  // resurrect an older cancelled held failure. A held group keeps only what
  // follows its held failure, so a later cancellation or rerun still answers
  // the hold while a run another held failure replaced stays gone.
  const laterRuns = runs.filter((run) => {
    const through = heldThrough.get(JSON.stringify([run.app, run.name]));
    return (
      retainedIds.has(run.id) && (through === undefined || run.id > through)
    );
  });
  const laterVerdict = ciVerdictOf(
    laterRuns,
    statuses,
    runsUnreadable,
    head,
    workflowRuns,
    new Set(),
    supersededOpts,
  );
  const reading = runsUnreadable
    ? null
    : readChecks(runs, workflowRuns, heldIds, supersededOpts);
  const laterReading =
    heldRuns.length > 0 && !runsUnreadable
      ? readChecks(laterRuns, workflowRuns, new Set(), supersededOpts)
      : null;
  const laterPending = laterReading?.pending.map((r) => r.name) ?? [];
  const unsettled = new Set([
    ...(reading?.pending.map((r) => r.name) ?? []),
    ...(reading?.cancelled.map((r) => r.name) ?? []),
    ...laterPending,
    ...(laterReading?.cancelled.map((r) => r.name) ?? []),
  ]);
  const runCompletion = checkRunCompletionFrom(
    ownRuns,
    runsUnreadable,
    workflowRuns,
    unsettled,
    runsUnreadable
      ? []
      : latestPerName(withoutSuperseded(ownRuns, workflowRuns, supersededOpts)),
    supersededOpts,
  );
  const verdict =
    preservedVerdict === "green" ? laterVerdict : preservedVerdict;
  return {
    ci:
      heldRuns.length > 0 && verdict === "green"
        ? `held: ${heldRuns.map((r) => r.name).join(", ")}`
        : verdict,
    failingCheckNames: failingNames(
      runs,
      statuses,
      runsUnreadable,
      workflowRuns,
      heldIds,
      supersededOpts,
    ),
    failingCheckRunNames: failingCheckRunNames(
      runs,
      runsUnreadable,
      workflowRuns,
      heldIds,
      supersededOpts,
    ),
    failingStatusNames: failingStatusNames(statuses),
    pendingCheckRunNames: pendingCheckRunNamesFrom(
      reading?.pending ?? [],
      runsUnreadable,
      laterPending,
    ),
    pendingStatusNames: pendingStatusNames(statuses),
    unsettledCheckRunNames: runCompletion.unsettled,
    unsettledStatusNames: unsettledStatusNames(statuses),
    completedCheckRunNames: runCompletion.completed,
    completedStatusNames: completedStatusNames(statuses),
    failingRuns: failingRunsOf(runs, workflowRuns, heldIds, supersededOpts),
    failingStatuses: failingStatusesOf(statuses),
  };
}

/**
 * The reviewer's own record of what it reviewed, read from the newest STICKY
 * comment it posted: its SHA, round, last-updated and skip-notice markers,
 * TOGETHER. Restricted to comments carrying the sticky marker: the reviewer
 * posts inline comments and can post auxiliary ones, and any of those quoting
 * or carrying a marker would otherwise override the real witness.
 *
 * Every field comes off the SAME comment, never independently: pairing a
 * fresh round, a timestamp or a skip notice from one comment with a stale SHA
 * from another would misreport what the reviewer actually witnessed. A
 * comment carrying no SHA marker may be the no-stamp skip witness only where
 * no stamped sticky exists; it can never pair its fields with an earlier
 * SHA. Within one body the last SHA marker wins (matchAll, not `.match`).
 * `parseReviewRound` is `summary-findings.ts`'s parser, so the round grammar
 * has one recognizer.
 *
 * `null` when the query itself failed, and `{ sha: '', … }` when the reviewer
 * has posted no sticky. The distinction is the whole point of the second
 * witness: collapsing a failed request into "no marker exists" makes the
 * caller fall back to the check-run — which is queried BY the head and
 * therefore always agrees — so a timeout or a 403 would let a stale sticky
 * marker slip past the one check that catches it.
 */
export async function reviewerStickyMarkers(
  owner: string,
  repo: string,
  pr: string,
): Promise<ReviewerSticky | null> {
  const comments = await listedComments(owner, repo, pr);
  if (comments === null) return null;

  return reviewerStickyIn(
    comments,
    isReviewerLogin,
    STICKY_MARKER,
    SHA_MARKER,
    skipNoticeMarker(),
  );
}

/** The pull request's conversation comments, every page, as an observation for the evaluation's verdict (`paged-read.ts`); `null` when unreadable. */
async function listedComments(
  owner: string,
  repo: string,
  pr: string,
): Promise<unknown[] | null> {
  const r = await slurpPages(
    `repos/${owner}/${repo}/issues/${pr}/comments?per_page=100`,
    "observed",
    { stderr: "pipe" },
  );
  const pages = r.code === 0 ? parsePages(r.stdout) : null;
  return pages?.flatMap((page) => (Array.isArray(page) ? page : [])) ?? null;
}

export interface UnresolvedThread {
  threadId: string;
  [extra: string]: unknown;
}

/**
 * The thread enumerator — `list-unresolved-threads.ts` from
 * /resolve-review-comments, the one canonical implementation — bounded by the
 * helper deadline like every other network reach. `null` on any failure.
 */
export async function unresolvedThreads(
  pr: string,
  botsOnly: boolean,
  timeoutSec: number,
): Promise<UnresolvedThread[] | null> {
  // `--no-alerts`: the status reads threads, never their code scanning
  // alerts, so it spends no alert read per poll.
  const args = [
    pr,
    "--no-alerts",
    "--verify-authors",
    ...(botsOnly ? ["--bots-only"] : []),
  ];
  const r = await runListUnresolvedThreads(args, {
    timeoutSec,
    stderr: "ignore",
  });
  if (r.code !== 0) return null;
  const threads: UnresolvedThread[] = [];
  for (const line of r.stdout.split("\n")) {
    if (line.trim() === "") continue;
    try {
      // Shape-checked, not merely parsed. `JSON.parse` hands back `any`, so a
      // line that is valid JSON but not a thread — `null`, `5`, `"x"` — became
      // a COUNTED thread, and evaluate.ts derives threadsOpen/liveThreads from
      // this length: a stray line changed the convergence verdict instead of
      // failing the read. summaryFindings
      // below already shape-checks its payload.
      const parsed: unknown = JSON.parse(line);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        typeof (parsed as { threadId?: unknown }).threadId !== "string"
      )
        return null;
      threads.push(parsed as UnresolvedThread);
    } catch {
      return null;
    }
  }
  return threads;
}

/**
 * `statuses`, plus each publisher's own newest status for every `pinned`
 * context, so a pinned requirement can be met by a status its app
 * published. The combined statuses carry no `appId` and so meet no pin. No
 * read when nothing pinned has a status; `null` when the publishers cannot
 * be read.
 */
export async function attributeStatuses(
  owner: string,
  repo: string,
  sha: string,
  statuses: readonly CommitStatus[],
  pinned: readonly string[],
): Promise<(CommitStatus & { appId?: number | null })[] | null> {
  const contexts = [...new Set(pinned)].filter((context) =>
    statuses.some((status) => sameContext(status.context, context)),
  );
  if (contexts.length === 0) return [...statuses];
  const published = await statusesByPublisher(owner, repo, sha, contexts);
  if (published === null) return null;
  return [...statuses, ...published];
}

/** Status contexts are case-insensitive on GitHub. */
function sameContext(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
