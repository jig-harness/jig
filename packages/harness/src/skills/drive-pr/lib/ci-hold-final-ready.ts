import {
  completedRequiredCi,
  type LabelTransition,
  pastCompletedSkips,
  pastReleasedSkips,
  requiredCiStartedAt,
  requirementsWithoutRun,
} from "./ci-hold.ts";
import {
  checkRunsRead,
  readCiState,
  readHoldTransitions,
  readPrSnapshot,
  valueOrNull,
} from "./ci-hold-state.ts";
import type { CiPolicy } from "../../../../../../plugin/shared/drive/ci-policy.ts";
import {
  anyCiOnHead,
  BASE_MERGE_CI_PENDING,
  listingStopExit,
  type ProofRead,
  requiredCiAggregateIsGreen,
} from "./ci-proof.ts";
import { fail } from "../../../../../../plugin/shared/drive/cli.ts";
import { failFinalCiRead } from "./driver/failure-kind.ts";
import type { ListingCutShort } from "./paged-read.ts";
import type { CiHoldState } from "./state/schema.ts";
import { attributeStatuses, commitStatusesFor } from "./status/evidence.ts";
import { skipPreservedOptions } from "./skip-evidence.ts";
import {
  rerunAwaitsResult,
  withoutRerunning,
  withoutSuperseded,
  workflowRunsBehind,
} from "./status/workflow-runs.ts";

interface FinalProofOptions {
  requireSuccess: boolean;
  classifyPending: boolean;
}

const latestOf = (values: readonly LabelTransition[]): LabelTransition | null =>
  values.at(-1) ?? null;

function holdLabelOf(policy: CiPolicy): string {
  if (policy.holdLabel === null)
    fail(1, "ci-hold: no hold label is configured (ci.hold_label)");
  return policy.holdLabel;
}

function listingStop(cut: ListingCutShort): number {
  console.error(`ci-hold: ${cut.reason}`);
  return listingStopExit(cut.pagesRead);
}

/** What final-ready answers for a proof that failed: wait, unless its listing was cut short. */
function proofStop(
  proof: Extract<ProofRead, { ok: false }>,
  baseMerge = false,
): number {
  if (baseMerge && proof.pending === true)
    process.stdout.write(`${BASE_MERGE_CI_PENDING}\n`);
  return proof.cutShort === undefined ? 4 : listingStop(proof.cutShort);
}

async function incompleteRequiredChecks(
  pr: string,
  head: string,
  completed: (requireSuccess: boolean) => boolean,
  classifyPending: boolean,
): Promise<Extract<ProofRead, { ok: false }>> {
  if (!classifyPending) return { ok: false };
  const evidence = await requiredCiAggregateIsGreen(head, pr);
  return evidence.ok ? { ok: false, pending: !completed(false) } : evidence;
}

/**
 * `requireSuccess` is opt-in, not the default, because this proof has two
 * callers with different needs for the same "not yet ready" exit code:
 *
 * - `drive.ts` treats exit 4 as "still pending — sleep and retry", and
 *   separately re-derives the actual green/red verdict from
 *   `drive-status.ts`'s own `.ci` field once this returns 0. It never asks
 *   this function to distinguish "not fresh yet" from "fresh but failed" —
 *   doing so anyway made a genuinely failed required check indistinguishable
 *   from a still-catching-up one, so the driver retried forever instead of
 *   ever reaching its own red-CI detection (measured: `drive.ts loop
 *   control > stops for /fix-ci when the … witness completed red` timed out
 *   at 30s instead of exiting).
 * - `announce-merge-ready.ts` calls this repeatedly across one run as its
 *   ONLY re-confirmation that CI is still trustworthy — unlike `drive.ts`,
 *   it has no separate green/red re-check at each of those call sites (only
 *   a single aggregate-status snapshot taken once, up front). A required
 *   check rerun and failed after that snapshot but before a later
 *   confirmation was therefore invisible to it — passing
 *   `requireSuccess: true` is what closes that race for
 *   this caller specifically, without changing what exit 4 means for the
 *   other one.
 */
/** Re-read all CI evidence for both the initial proof and final verification. */
async function finalCiProofGreen(
  policy: CiPolicy,
  pr: string,
  head: string,
  persisted: Extract<CiHoldState, { phase: "released" }> | null,
  { requireSuccess, classifyPending }: FinalProofOptions,
): Promise<
  { ok: true; startedAt: string | null } | Extract<ProofRead, { ok: false }>
> {
  const listing = await checkRunsRead(head);
  if (listing.cutShort !== null)
    return { ok: false, cutShort: listing.cutShort };
  const allRuns = valueOrNull(listing.runs);
  if (allRuns === null) return { ok: false };
  // A cancelled run another run replaced proves nothing about a required
  // check, however its check-run ids interleave with the replacement's.
  const workflowRuns = await workflowRunsBehind(
    "{owner}",
    "{repo}",
    head,
    allRuns,
  );
  const supersededOpts = await skipPreservedOptions(allRuns, workflowRuns, {
    pr,
    head,
  });
  // A run being re-run has its failed jobs replaced: they witness nothing.
  const settled = withoutSuperseded(allRuns, workflowRuns, supersededOpts);
  // A newer skip looked at nothing, so it cannot stand in for the rerun that
  // is still outstanding.
  if (rerunAwaitsResult(settled, workflowRuns))
    return { ok: false, pending: true };
  const eligible = withoutRerunning(settled, workflowRuns);
  const required = policy.requiredChecks;
  const apps = policy.requiredApps;
  const noHold = policy.holdLabel === null;
  const runs =
    persisted !== null
      ? pastReleasedSkips(
          eligible,
          required,
          head,
          persisted.createdAt,
          persisted.checkRunWatermark,
          persisted.source === "external",
          apps,
        )
      : noHold
        ? eligible
        : pastCompletedSkips(eligible, required, head, apps);
  // A required context with no check run on the head may be a legacy commit
  // status; read them only then, and never against an unlabel floor.
  const withoutRun =
    persisted === null
      ? requirementsWithoutRun(runs, required, head, apps)
      : [];
  const read =
    withoutRun.length > 0
      ? await commitStatusesFor("{owner}", "{repo}", head)
      : [];
  if (read === null) return { ok: false };
  const statuses = await attributeStatuses(
    "{owner}",
    "{repo}",
    head,
    read,
    withoutRun.flatMap((r) => (r.appId === undefined ? [] : [r.context])),
  );
  if (statuses === null) return { ok: false };
  const complete = (success: boolean) =>
    completedRequiredCi(
      runs,
      required,
      head,
      persisted?.createdAt,
      success,
      persisted?.checkRunWatermark ?? 0,
      persisted?.source === "external",
      persisted === null && noHold,
      { apps, statuses },
    );
  if (!complete(requireSuccess))
    return incompleteRequiredChecks(pr, head, complete, classifyPending);
  const overall = await overallCiProof(policy, pr, head, requireSuccess);
  if (!overall.ok) return overall;
  return {
    ok: true,
    startedAt: requiredCiStartedAt(runs, required, head, apps),
  };
}

/** The overall verdict: strict success where asked, and CI registered where no check is named. */
async function overallCiProof(
  policy: CiPolicy,
  pr: string,
  head: string,
  requireSuccess: boolean,
): Promise<ProofRead> {
  if (requireSuccess) {
    const aggregate = await requiredCiAggregateIsGreen(head, pr);
    if (!aggregate.ok) return aggregate;
  }
  // Branch protection names no check: the overall verdict decides, and it
  // reads green before any workflow has registered on the head.
  return policy.requiredChecks.length === 0 && policy.derived
    ? anyCiOnHead(head)
    : { ok: true };
}

/**
 * Re-proves CI green AND re-snapshots state, exact head, hold label, and the
 * label timeline right before `finalReady` commits to returning success —
 * closing (not just narrowing to the entry read) the window every earlier
 * read in this call spends on the network. A push or label re-add landing
 * in that window is otherwise invisible: this function only ever
 * snapshotted the PR once, at entry, unlike `set-verified` (drive-state.ts),
 * which already re-verifies before its own commit for the identical reason.
 *
 * The CI proof runs FIRST, the PR/timeline snapshot LAST — the opposite order
 * an earlier version used. `finalReady`'s caller cares most about exactly ONE
 * fact staying current at the instant this returns: whether `head` is genuinely
 * still the PR's head, unheld. Checking that LAST, after the CI proof's own
 * remote reads have already happened, shrinks the residual race to that one
 * final read's own round-trip — the same "nothing may follow the last read"
 * reasoning other fail-closed checks in this codebase already apply.
 *
 * `expectation` selects which timeline shape the caller's branch requires —
 * `emptyTimeline` for "no hold was ever applied", the persisted event id
 * otherwise, and `null` for a repository without a hold label, whose
 * timeline is never read.
 */
async function stillCurrentForFinalReady(
  policy: CiPolicy,
  pr: string,
  head: string,
  persisted: Extract<CiHoldState, { phase: "released" }> | null,
  expectation: { emptyTimeline: true } | { latestTransitionId: string } | null,
  options: FinalProofOptions,
): Promise<
  { ok: true; startedAt: string | null } | Extract<ProofRead, { ok: false }>
> {
  if (options.requireSuccess) {
    const proof = await finalCiProofGreen(policy, pr, head, persisted, options);
    if (!proof.ok) return proof;
    const finalLive = await finalReadySnapshot(policy, pr, head, expectation);
    return finalLive === null
      ? { ok: false }
      : { ok: true, startedAt: proof.startedAt };
  }
  return (
    (await finalReadySnapshot(policy, pr, head, expectation)) ?? { ok: false }
  );
}

async function finalReadySnapshot(
  policy: CiPolicy,
  pr: string,
  head: string,
  expectation: { emptyTimeline: true } | { latestTransitionId: string } | null,
): Promise<{ ok: true; startedAt: null } | null> {
  // Timeline BEFORE head/state/held — putting the CI proof first and this
  // snapshot last is not enough if `snapshot()` (the head check) still runs
  // BEFORE `transitions()`: the head check is then not the temporally last
  // remote read, and a push landing in the window `transitions()` spends on the
  // network is invisible (head identity is exactly the one fact this function
  // exists to keep fresh). No further reordering closes the gap completely:
  // GitHub's REST API has no compare-and-swap, so SOME read is always last and
  // a mutation landing in ITS OWN round-trip stays unobservable — the
  // identical, explicitly accepted residual `drive-state.ts`'s own
  // `stillFullyCurrent()`/post-write check documents for the same reason. This
  // ordering puts that irreducible tail on the one fact worth protecting most.
  if (expectation !== null) {
    const finalTimeline = valueOrNull(
      await readHoldTransitions(pr, holdLabelOf(policy)),
    );
    if (finalTimeline === null) return null;
    const timelineMatches =
      "emptyTimeline" in expectation
        ? finalTimeline.length === 0
        : latestOf(finalTimeline)?.id === expectation.latestTransitionId;
    if (!timelineMatches) return null;
  }
  const finalLive = valueOrNull(await readPrSnapshot(pr, policy.holdLabel));
  return finalLive !== null &&
    finalLive.state === "OPEN" &&
    finalLive.head === head &&
    !finalLive.held
    ? { ok: true, startedAt: null }
    : null;
}

async function verifyFinalHead(
  policy: CiPolicy,
  pr: string,
  head: string,
  persisted: Extract<CiHoldState, { phase: "released" }> | null,
  expectation: Parameters<typeof stillCurrentForFinalReady>[4],
  options: FinalProofOptions,
): Promise<number> {
  const proof = await finalCiProofGreen(policy, pr, head, persisted, options);
  if (!proof.ok) return proofStop(proof, options.classifyPending);
  const current = await stillCurrentForFinalReady(
    policy,
    pr,
    head,
    persisted,
    expectation,
    options,
  );
  if (!current.ok) return proofStop(current, options.classifyPending);
  process.stdout.write(
    `${persisted?.createdAt ?? current.startedAt ?? proof.startedAt ?? ""}\n`,
  );
  return 0;
}

export async function finalReady(
  policy: CiPolicy,
  pr: string,
  head: string,
  requireSuccess = false,
  mergedFrom?: string,
): Promise<number> {
  const live = valueOrNull(await readPrSnapshot(pr, policy.holdLabel));
  if (live === null) failFinalCiRead("ci-hold: cannot read the PR state");
  if (live.state !== "OPEN") return 5;
  if (live.head !== head || live.held) return 4;
  const options = { requireSuccess, classifyPending: mergedFrom !== undefined };
  if (policy.holdLabel === null)
    return verifyFinalHead(policy, pr, head, null, null, options);

  const persisted = await readCiState(pr);
  const timeline = valueOrNull(
    await readHoldTransitions(pr, holdLabelOf(policy)),
  );
  if (timeline === null)
    failFinalCiRead("ci-hold: cannot read the label timeline");
  if (persisted === null) {
    if (timeline.length !== 0) return 4;
    return verifyFinalHead(
      policy,
      pr,
      head,
      null,
      { emptyTimeline: true },
      options,
    );
  }
  if (
    persisted.phase !== "released" ||
    (persisted.head !== head && persisted.head !== mergedFrom) ||
    latestOf(timeline)?.id !== persisted.eventId
  )
    return 4;
  return verifyFinalHead(
    policy,
    pr,
    head,
    persisted,
    { latestTransitionId: persisted.eventId },
    options,
  );
}
