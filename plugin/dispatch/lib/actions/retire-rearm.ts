import type { Ledger } from "../../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { DRIVE_EXIT } from "../../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
/** Retire requests that can no longer launch, and surface undelivered requests as needs. */
import { checkedCoordinationListing } from "../tick-comments.ts";
import { verifyGitHubListing } from "../../../shared/trusted-authors.ts";
import { listCommentsKept } from "../../../shared/records/comment-pages.ts";
import { KILL_ESCALATE_MS } from "../../../skills/drive-pr/scripts/lib/proc.ts";
import { snapshotFromListing } from "../../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import type { Failure } from "../../../shared/outcome.ts";
import {
  branchHead,
  closedWithLabel,
  editLabels,
  pullStateLabels,
} from "../forge.ts";
import { commandLabel, hasCommand, type LabelConfig } from "../labels.ts";
import {
  latestRearmBinding,
  rearmBinding,
  writeRearmBinding,
} from "../rearm-binding.ts";
import { rearmStopOf } from "../sources/ledger-helpers.ts";
import { rearmFailureNotice } from "../notices.ts";
import { readFailureOf } from "../read-failures.ts";
import type {
  DrivenPr,
  Evidence,
  LaunchOutcome,
  RepoReport,
} from "../types.ts";
import { timeLeftMs, type ApplyState } from "./launch.ts";
import { pendingRearm } from "../rearm-state.ts";
import { OWNER_EFFECT_MS, runOwnerEffect } from "../owner-effects.ts";
import {
  clearRearmRequest,
  rearmWaitAge,
  settleRearmWaits,
} from "../rearm-waits.ts";

const REARM_WAIT_MS = 30 * 60_000;

/** The wait of a request bound to a running ledger whose driver this host cannot show gone. */
const RUNNING_BLOCK = "a running ledger whose driver is not shown gone";

/** Whether the request ended a wait a person must hear of: a launch it asked for, a moved stop, or a running driver never shown gone. */
function endsForPerson(evidence: Evidence): boolean {
  return (
    evidence.rearm === true ||
    evidence.rearmMoved === true ||
    typeof evidence.rearmBlocked === "string"
  );
}
const LONG_CAPACITY_WAIT_MS = 4 * 60 * 60_000;

/** Whether an observed structural blocker has outlasted the bound. */
export function rearmBlockExpired(
  state: ApplyState,
  repo: string,
  pr: DrivenPr,
  kind: "tree" | "stop",
  reason: string,
): boolean {
  const request = pr.evidence.rearmRequestId;
  return (
    typeof request === "number" &&
    rearmWaitAge({ repo, pr: pr.number, request, kind }, reason, state.root) >=
      REARM_WAIT_MS
  );
}

/** One capacity entry per waiting request in the line's current capacity view. */
export function reportRearmCapacity(
  state: ApplyState,
  repo: string,
  pr: DrivenPr,
  outcome: LaunchOutcome,
  capacity: "accounts" | "load",
): void {
  const request = pr.evidence.rearmRequestId;
  const load = state.load;
  if (
    load === undefined ||
    typeof request !== "number" ||
    rearmWaitAge(
      { repo, pr: pr.number, request, kind: "capacity" },
      "capacity",
      state.root,
    ) < LONG_CAPACITY_WAIT_MS
  )
    return;
  const detail = `rearm request queued for at least 4 hours: ${outcome.detail}`;
  if (capacity === "load") {
    const existing = load.holds.at(-1);
    if (
      existing?.repo === repo &&
      existing.target === outcome.target &&
      existing.held
    )
      existing.detail = detail;
  } else {
    load.holds.push({
      repo,
      target: outcome.target,
      kind: "drive",
      gauge: "accounts",
      detail,
      held: true,
    });
  }
}

export function failedRearmRequest(
  report: RepoReport,
  slug: string,
  pr: DrivenPr,
  reason: string,
): void {
  report.actions.push({
    stage: "notify",
    cause: "needs-person",
    target: `PR #${pr.number}`,
    record: "forge",
    reason,
    evidence: {
      url: pr.url,
      rearmFailedRequest: pr.evidence.rearmRequestId ?? null,
    },
    notice: rearmFailureNotice(slug, pr, reason),
  });
}

/** An accepted launch still awaiting its label removal is delivered, not a request that could not launch. */
function delivered(state: ApplyState, slug: string, pr: DrivenPr): boolean {
  return state.records.some(
    ({ record, state: launchState }) =>
      record.repo === slug &&
      Number(record.pr) === pr.number &&
      pendingRearm(record, launchState),
  );
}

/** Why a request waiting on a running ledger's driver ends: it outlasted the wait; `null` while it waits. */
function blockedRetirement(
  state: ApplyState,
  slug: string,
  pr: DrivenPr,
): string | null {
  return rearmBlockExpired(state, slug, pr, "stop", RUNNING_BLOCK)
    ? `the rearm request waited 30 minutes for this host to show the running drive's driver gone: ${String(pr.evidence.rearmBlocked)}`
    : null;
}

function retirementReason(
  state: ApplyState,
  slug: string,
  report: RepoReport,
  pr: DrivenPr,
): string | null {
  const { rearmExpired, rearmRequestId, rearm } = pr.evidence;
  if (typeof pr.evidence.rearmBlocked === "string")
    return blockedRetirement(state, slug, pr);
  if (typeof rearmExpired === "string") {
    const { rearmMovedTo, rearmMovedGeneration } = pr.evidence;
    if (
      typeof rearmMovedTo === "number" &&
      !rearmBlockExpired(
        state,
        slug,
        pr,
        "stop",
        `${rearmMovedTo}/${rearmMovedGeneration}`,
      )
    )
      return null;
    return rearmExpired;
  }
  if (rearm !== true) return null;
  const failure = report.actions.find(
    (a) =>
      a.target === `PR #${pr.number}` &&
      a.evidence.rearmFailedRequest === rearmRequestId &&
      typeof rearmRequestId === "number",
  );
  return delivered(state, slug, pr) ? null : (failure?.reason ?? null);
}

function deadline(state: ApplyState): { timeoutSec?: number } | null {
  const left = timeLeftMs(state);
  if (left === null) return {};
  const timeoutSec = Math.floor((left - KILL_ESCALATE_MS) / 1000);
  return timeoutSec > 0 ? { timeoutSec } : null;
}

interface Retirement {
  state: ApplyState;
  slug: string;
  report: RepoReport;
  label: string;
  login: string | null;
}

function recordFault(run: Retirement, source: string, fault: Failure): void {
  const failure = readFailureOf(fault);
  run.report.records.push({
    record: "forge",
    source,
    ok: false,
    detail: fault.reason,
    ...(failure === undefined ? {} : { failure }),
  });
}

function endedBinding(
  requestId: number,
  reason: string,
  evidence: Evidence,
  room: ReturnType<typeof deadline> & object,
) {
  const moved =
    typeof evidence.rearmMovedTo === "number" &&
    typeof evidence.rearmMovedGeneration === "number"
      ? {
          failureStop: {
            comment: evidence.rearmMovedTo,
            generation: evidence.rearmMovedGeneration,
          },
        }
      : {};
  return {
    requestId,
    reason,
    ...(endsForPerson(evidence) ? { needsPerson: true as const } : {}),
    ...moved,
    deadline: room,
  };
}

/** Whether the request a retirement just ended is still the newest one, over a listing whose records all verify. */
async function stillNewest(
  run: Retirement,
  pr: number,
  requestId: number,
): Promise<boolean> {
  const { state, slug, label, login } = run;
  const target = { repo: slug, number: pr };
  const source = `PR #${pr} rearm request`;
  const room = deadline(state);
  if (room === null) return false;
  const comments = await listCommentsKept(target, room);
  if (!comments.ok) {
    recordFault(run, source, comments.failure);
    return false;
  }
  const checked = checkedCoordinationListing(
    slug,
    pr,
    await verifyGitHubListing(slug, comments.value, login, room),
  );
  if (!checked.ok) {
    recordFault(run, source, checked.failure);
    return false;
  }
  return (
    latestRearmBinding(target, login, checked.value, label)?.id === requestId
  );
}

function writeRetirement<T>(
  run: Retirement,
  write: (room: NonNullable<ReturnType<typeof deadline>>) => Promise<T>,
): Promise<T | undefined> {
  const owner = run.state.ownerPermits?.get(run.slug);
  return runOwnerEffect(owner, "labels", () => {
    const room = deadline(run.state);
    if (room === null) return Promise.resolve(undefined);
    if (owner === undefined) return write(room);
    return write({
      timeoutSec: Math.min(
        room.timeoutSec ?? Infinity,
        OWNER_EFFECT_MS / 1_000,
      ),
    });
  });
}

async function endRetiredBinding(
  run: Retirement,
  pr: number,
  requestId: number,
  why: string,
  evidence: Evidence,
): Promise<boolean> {
  const ended = await writeRetirement(run, (room) =>
    writeRearmBinding(
      { repo: run.slug, number: pr },
      run.login,
      run.label,
      null,
      endedBinding(requestId, why, evidence, room),
    ),
  );
  if (ended === undefined) return false;
  if (!ended.ok) {
    recordFault(run, `PR #${pr} rearm request`, ended.failure);
    return false;
  }
  return stillNewest(run, pr, requestId);
}

/** End this exact request before removing its shared label. */
async function retire(
  run: Retirement,
  pr: number,
  why: string,
  evidence: Evidence,
): Promise<void> {
  const { state, slug, report, label } = run;
  const source = `PR #${pr} rearm request`;
  const requestId = evidence.rearmRequestId;
  if (
    typeof requestId === "number" &&
    evidence.rearmCancelled !== true &&
    !(await endRetiredBinding(run, pr, requestId, why, evidence))
  )
    return;
  const removed = await writeRetirement(run, (room) =>
    editLabels(slug, pr, [], [label], room.timeoutSec),
  );
  if (removed === undefined) return;
  if (!removed.ok) {
    recordFault(run, source, removed.failure);
    return;
  }
  report.records.push({
    record: "forge",
    source,
    ok: true,
    detail: `removed ${label}: ${why}`,
  });
  if (typeof requestId === "number")
    clearRearmRequest(slug, pr, requestId, state.root);
}

/** Only the label, request marker, and stopped ledger are needed for retirement. */
async function readRequest(
  run: Retirement,
  pr: number,
  open: boolean,
  tick: Evidence = {},
) {
  const { state, slug, label, login } = run;
  const source = `PR #${pr} rearm request`;
  const viewRoom = deadline(state);
  if (viewRoom === null) return null;
  const view = await pullStateLabels(slug, pr, viewRoom.timeoutSec, open);
  if (!view.ok) {
    recordFault(run, source, view.failure);
    return null;
  }
  const { state: prState, labels } = view.value;
  if ((prState === "OPEN") !== open || !labels.includes(label)) return null;
  if (!(await retirementBaseMatches(run, source, tick, view.value)))
    return null;
  const commentsRoom = deadline(state);
  if (commentsRoom === null) return null;
  const target = { repo: slug, number: pr };
  const comments = await listCommentsKept(target, commentsRoom);
  if (!comments.ok) {
    recordFault(run, source, comments.failure);
    return null;
  }
  const checked = checkedCoordinationListing(
    slug,
    pr,
    await verifyGitHubListing(slug, comments.value, login, commentsRoom),
  );
  if (!checked.ok) {
    recordFault(run, source, checked.failure);
    return null;
  }
  const binding = readBinding(run, pr, checked.value, open, view.value, tick);
  return binding === null ? null : { prState, evidence: binding };
}

/** A retirement decided for a conflict pair waits if the base changed or could not be read. */
async function retirementBaseMatches(
  run: Retirement,
  source: string,
  tick: Evidence,
  view: { mergeable?: string; baseRef?: string },
): Promise<boolean> {
  if (tick.staleConverged !== true || view.mergeable !== "CONFLICTING")
    return true;
  const room = deadline(run.state);
  if (room === null) return false;
  if (!view.baseRef) {
    recordFault(run, source, {
      code: "unreadable",
      reason: "the pull request base branch could not be read again",
    });
    return false;
  }
  const base = await branchHead(run.slug, view.baseRef, room.timeoutSec);
  if (!base.ok) {
    recordFault(run, source, base.failure);
    return false;
  }
  return base.value === tick.baseSha;
}

/** Recheck the request against the live ledger stop or the head it asked to arm. */
function readBinding(
  run: Retirement,
  pr: number,
  comments: readonly unknown[],
  open: boolean,
  view: { head?: string; mergeable?: string },
  tick: Evidence,
): Evidence | null {
  const { slug, label, login } = run;
  const source = `PR #${pr} rearm request`;
  const target = { repo: slug, number: pr };
  if (!open) return rearmBinding(target, login, comments, label, null);
  const { canonical, malformed } = snapshotFromListing(comments, login);
  if (canonical === null && malformed.length === 0) {
    if (view.head)
      return rearmBinding(target, login, comments, label, null, view.head);
    recordFault(run, source, {
      code: "unreadable",
      reason: "the pull request head could not be read again",
    });
    return null;
  }
  if (canonical?.parsed.kind !== "ledger") {
    recordFault(run, source, {
      code: "unreadable",
      reason: "the drive ledger could not be read again",
    });
    return null;
  }
  const ledger = canonical.parsed.ledger;
  if (!sameConvergedFacts(ledger, view, tick)) return null;
  // The tick's own reading of the driver of a running ledger stands for this re-read.
  const stop = rearmStopOf(
    ledger,
    canonical.comment.id,
    tickPresence(tick),
    tick.staleConverged === true,
  );
  return rearmBinding(target, login, comments, label, stop);
}

/** A changed or undecided forge read cannot retire a matching converged request. */
function sameConvergedFacts(
  ledger: Ledger,
  view: { head?: string; mergeable?: string },
  tick: Evidence,
): boolean {
  return (
    ledger.driver.exit !== DRIVE_EXIT.CONVERGED ||
    (view.head === tick.headSha &&
      view.mergeable === tick.mergeable &&
      (ledger.verifiedSha || null) === tick.verifiedSha)
  );
}

/** What the tick showed of a running ledger's driver, as its request evidence carries it; `null` when it read none. */
function tickPresence(tick: Evidence): { gone: boolean; why: string } | null {
  if (typeof tick.rearmBlocked === "string")
    return { gone: false, why: tick.rearmBlocked };
  return tick.rearm === true ? { gone: true, why: "" } : null;
}

async function retireClosed(run: Retirement): Promise<void> {
  const room = deadline(run.state);
  if (room === null) return;
  const closed = await closedWithLabel(run.slug, run.label, room.timeoutSec);
  if (!closed.ok) {
    recordFault(run, "closed rearm requests", closed.failure);
    return;
  }
  for (const pr of closed.value) {
    if (deadline(run.state) === null) return;
    const current = await readRequest(run, pr.number, false);
    if (current === null) continue;
    const why =
      current.prState === "MERGED"
        ? "the pull request merged"
        : "the pull request closed";
    await retire(run, pr.number, why, current.evidence);
  }
}

/** A request that ended on a moved stop or a spent wait is notified once. */
function noticeFailure(
  report: RepoReport,
  slug: string,
  now: DrivenPr,
  why: string,
): void {
  const ended = endsForPerson(now.evidence);
  const told = report.actions.some(
    (a) =>
      a.target === `PR #${now.number}` &&
      a.evidence.rearmFailedRequest === now.evidence.rearmRequestId,
  );
  if (ended && !told) failedRearmRequest(report, slug, now, why);
}

export async function retireRearmRequests(
  state: ApplyState,
  slug: string,
  report: RepoReport,
  labels: LabelConfig,
  observed: readonly DrivenPr[],
  requested: ReadonlySet<number> | null,
  login: string | null,
): Promise<void> {
  const label = commandLabel(labels, "rearm");
  const run = { state, slug, report, label, login };
  settleRearmWaits(slug, requested, state.root);
  for (const pr of observed) {
    if (deadline(state) === null) return;
    if (!pr.labels?.includes(label)) continue;
    const why = retirementReason(state, slug, report, pr);
    if (why === null) continue;
    const current = await readRequest(run, pr.number, true, pr.evidence);
    if (
      current === null ||
      current.evidence.rearmRequestId !== pr.evidence.rearmRequestId
    )
      continue;
    const now = { ...pr, evidence: current.evidence };
    if (retirementReason(state, slug, report, now) !== why) continue;
    // Planning withholds a held pull request's notifications, so the notice waits; the binding keeps the failure for after the release.
    if (!hasCommand(labels, pr.labels, "hold"))
      noticeFailure(report, slug, now, why);
    await retire(run, pr.number, why, now.evidence);
  }
  await retireClosed(run);
}
