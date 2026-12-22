/**
 * Decide and settle an active CI hold when `drive.ts` stops or parks before
 * convergence.
 *
 * One rule governs every stop while this driver owns the pull request and
 * holds an unreleased `ciHold`:
 *
 *   - Ignore (never mutate the label, record nothing kept): dry runs, no
 *     active hold, `CONVERGED` (convergence already settled it), `PR_NOT_OPEN`
 *     (merged/closed), and ownership-loss/refusal stops (`TAKEN_OVER`,
 *     `SINGLE_INSTANCE_LOCK`, `DRIVE_HELD_BY_OTHER_WORKTREE`, or a compromised
 *     or displaced driver).
 *   - Keep (record the reason, and the head and transition the one guarded
 *     release command names, on the stop event so the ledger, handoff and
 *     status output show both): locks
 *     retained over an unwitnessed pass, signal shutdown, `FORGE_RATE_LIMITED`
 *     (or a fenced forge rate limit), `CHECK_RUNS_UNREADABLE`, `PR_CONFLICTING`,
 *     short-horizon automatic re-arm stops (`NOT_SETTLED`, `WORKTREE_UNCLEAN`,
 *     `PASS_PERMISSION_REQUIRED`), an interrupted acquisition (`phase:
 *     "acquiring"`), an adopted hold (`adopted: true`), or a stop that already
 *     failed a CI-hold release (`READY_FAILURE_CI_HOLD`, or `FINAL_CI_FAILURE`
 *     on `ci-hold.ts release`).
 *   - Release through the guarded `ci-hold.ts release` on the live pull
 *     request head: every park (`HITL_PARKED`, `QUOTA_PARKED`), error stop
 *     (`INDETERMINATE`, `UNSUPPORTED_CLI`, uncaught driver error / thrown
 *     refusal), and person-facing stop (`MAX_ROUNDS`, `REVIEWER_FAILED`,
 *     `STALLED`, `PASS_DEADLINE` with locks released, `MAILBOX_STOPPED`,
 *     `MAILBOX_PAUSE_TIMEOUT`, `REVIEW_SKIPPED`, `CI_REPAIR_SPENT`,
 *     `CI_INFRA_PERSISTED`). If the live head cannot be read or the guarded
 *     release is not confirmed, fall back to recording the kept-hold reason
 *     and what its release must name without changing the stop's exit code.
 */
import { holdLabelPolicy } from "../../../../../../../plugin/shared/drive/ci-policy.ts";
import {
  ciHoldTimeoutSeconds,
  run,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import { attempt } from "../../../../../../../plugin/shared/outcome.ts";
import { failureText } from "../../../../shared/failure-text.ts";
import { fencedForgeLimit } from "../../../../../../../plugin/shared/outbound/forge-limit-seen.ts";
import type { PrSnapshot } from "../ci-hold.ts";
import {
  exactReleaseOf,
  readHoldTransitions,
  readPrSnapshot,
  settleInterruptedRelease,
  writeCiState,
} from "../ci-hold-state.ts";
import { scriptArgv } from "../scripts.ts";
import type { CiHoldState, DriveState } from "../state/schema.ts";
import { readStateSnapshot } from "../state/snapshot.ts";
import {
  holdFallbackHead,
  holdTransitionId,
  releaseHoldCommand,
  type StopCiHold,
  stopCiHoldOf,
} from "../state/stop-ci-hold-record.ts";
import { peekResolvedStateDir } from "../state/store.ts";
import { READY_FAILURE_CI_HOLD } from "../status/probe-stop.ts";
import { DRIVE_EXIT } from "../status/terminal-states.ts";
import { childFailureDetail, logChildStderr } from "./failure-stop.ts";
import { ciHold } from "./paths.ts";
import { driverRuntime } from "./runtime.ts";

export type StopCiHoldAction =
  | { action: "ignore" }
  | { action: "release" }
  | { action: "keep"; reason: string };

export interface StopCiHoldInput {
  code: number | null;
  signal: boolean;
  dryRun: boolean;
  locksRetained: boolean;
  ownershipLost: boolean;
  rateLimited: boolean;
  hold: CiHoldState | null;
  stopProbe: { state: string; reason: string } | null;
}

const KEEP_REASONS: ReadonlyMap<number, string> = new Map([
  [
    DRIVE_EXIT.FORGE_RATE_LIMITED,
    "the forge rate limit is spent, so the drive did not send a CI hold release before the reset",
  ],
  [
    DRIVE_EXIT.CHECK_RUNS_UNREADABLE,
    "the head's check-runs listing could not be read whole, so the guarded release cannot establish its pre-unlabel check-run watermark",
  ],
  [
    DRIVE_EXIT.PR_CONFLICTING,
    "the pull request conflicts with its base, so GitHub will not run pull-request CI until the conflict is resolved",
  ],
  [
    DRIVE_EXIT.NOT_SETTLED,
    "the pull request has not settled yet; keeping the CI hold for the next arm",
  ],
  [
    DRIVE_EXIT.WORKTREE_UNCLEAN,
    "the worktree holds unshipped changes that the next arm will settle and push",
  ],
  [
    DRIVE_EXIT.PASS_PERMISSION_REQUIRED,
    "a headless pass stopped on a tool permission prompt; keeping the CI hold for the next arm in this worktree",
  ],
]);

/** Stops that leave the hold alone: convergence settled it, or it is another driver's or a closed pull request's. */
const IGNORED_STOPS: ReadonlySet<number | null> = new Set([
  DRIVE_EXIT.CONVERGED,
  DRIVE_EXIT.PR_NOT_OPEN,
  DRIVE_EXIT.TAKEN_OVER,
  DRIVE_EXIT.SINGLE_INSTANCE_LOCK,
  DRIVE_EXIT.DRIVE_HELD_BY_OTHER_WORKTREE,
]);

/** Why the way the drive ended keeps its hold; `undefined` when it does not. */
function endingKeepReason(input: StopCiHoldInput): string | undefined {
  if (input.locksRetained)
    return "a pass whose termination could not be witnessed may still act on this pull request";
  if (input.signal)
    return "the driver was stopped by a signal before it could release the CI hold";
  if (input.rateLimited) return KEEP_REASONS.get(DRIVE_EXIT.FORGE_RATE_LIMITED);
  return input.code === null ? undefined : KEEP_REASONS.get(input.code);
}

/** Why the hold itself must stay, whatever ended the drive; `undefined` when it need not. */
function holdKeepReason(hold: CiHoldState): string | undefined {
  if (hold.phase === "acquiring")
    return "the drive could not verify which label transition its interrupted CI hold acquisition created";
  return hold.phase !== "released" && hold.adopted === true
    ? "the drive kept an adopted CI hold that was not added by this drive"
    : undefined;
}

/** The reason of a stop that already failed a CI-hold release. */
function failedReleaseReason(
  probe: StopCiHoldInput["stopProbe"],
): string | undefined {
  const failed =
    probe?.state === READY_FAILURE_CI_HOLD ||
    (probe?.state === "FINAL_CI_FAILURE" &&
      probe.reason.startsWith("ci-hold.ts release:"));
  return failed ? probe?.reason : undefined;
}

/** Decide once whether a stop releases, keeps, or ignores an active CI hold. */
export function stopCiHoldPolicy(input: StopCiHoldInput): StopCiHoldAction {
  const { hold } = input;
  if (input.dryRun || hold === null || hold.phase === "released")
    return { action: "ignore" };
  if (input.ownershipLost || IGNORED_STOPS.has(input.code))
    return { action: "ignore" };
  const reason =
    endingKeepReason(input) ??
    holdKeepReason(hold) ??
    failedReleaseReason(input.stopProbe);
  return reason === undefined
    ? { action: "release" }
    : { action: "keep", reason };
}

function recordKeptHold(
  pr: string,
  label: string | null,
  reason: string,
  head: string,
  transition: string | null,
): StopCiHold | null {
  const kept = stopCiHoldOf({ reason, head, transition }) ?? null;
  driverRuntime.stopCiHold = kept;
  if (kept !== null) {
    const named = label === null ? "CI hold" : `CI hold '${label}'`;
    console.error(`drive.ts: keeping ${named} on PR #${pr}: ${kept.reason}`);
    console.error(`  Release: ${releaseHoldCommand(pr, kept)}`);
  }
  return kept;
}

function mayReadPrForKeep(
  code: number | null,
  opts: { signal: boolean; locksRetained: boolean },
  hold: CiHoldState,
): boolean {
  return (
    !opts.signal &&
    !opts.locksRetained &&
    fencedForgeLimit() === null &&
    code !== DRIVE_EXIT.FORGE_RATE_LIMITED &&
    code !== DRIVE_EXIT.CHECK_RUNS_UNREADABLE &&
    hold.phase !== "acquiring"
  );
}

interface ActiveHold {
  hold: CiHoldState;
  state: DriveState;
}

/** The CI hold this clone's state records as not yet released, if any. */
async function activeHold(pr: string): Promise<ActiveHold | null> {
  const stateDir = await peekResolvedStateDir();
  if (stateDir === null) return null;
  const stored = readStateSnapshot(stateDir, pr);
  if (!stored.ok) return null;
  const { state } = stored;
  return state.ciHold === null || state.ciHold.phase === "released"
    ? null
    : { hold: state.ciHold, state };
}

/**
 * Settle any active CI hold before recording a stop event. Never throws and
 * never changes the stop's exit code: a failure no step expected is reported,
 * and kept as the hold's reason once the hold itself was read.
 */
export async function settleStopCiHold(
  pr: string,
  code: number | null,
  opts: { dryRun: boolean; locksRetained: boolean; signal: boolean },
): Promise<StopCiHold | null> {
  driverRuntime.stopCiHold = null;
  if (opts.dryRun) return null;
  let active: ActiveHold | null = null;
  try {
    active = await activeHold(pr);
    return active === null
      ? null
      : await settleActiveHold(pr, code, opts, active);
  } catch (error) {
    const reason = `settling the CI hold failed: ${failureText(error)}`;
    console.error(`drive.ts: PR #${pr}: ${reason}`);
    if (
      active === null ||
      driverRuntime.compromised !== "" ||
      driverRuntime.displaced
    )
      return null;
    const { hold, state } = active;
    return recordKeptHold(
      pr,
      null,
      reason,
      holdFallbackHead(hold, state),
      holdTransitionId(hold),
    );
  }
}

async function settleActiveHold(
  pr: string,
  code: number | null,
  opts: { dryRun: boolean; locksRetained: boolean; signal: boolean },
  { hold, state }: ActiveHold,
): Promise<StopCiHold | null> {
  const ownershipLost =
    driverRuntime.compromised !== "" || driverRuntime.displaced;
  const decision = stopCiHoldPolicy({
    code,
    signal: opts.signal,
    dryRun: opts.dryRun,
    locksRetained: opts.locksRetained,
    ownershipLost,
    rateLimited: fencedForgeLimit() !== null,
    hold,
    stopProbe: driverRuntime.stopProbe,
  });
  if (decision.action === "ignore") return null;

  const labelRead = attempt("config", "read ci.hold_label", () =>
    holdLabelPolicy(),
  );
  if (!labelRead.ok || labelRead.value === null) {
    const reason = labelRead.ok
      ? "ci.hold_label is not configured, so the drive cannot release the recorded CI hold"
      : `could not read ci.hold_label configuration: ${labelRead.failure.reason}`;
    return recordKeptHold(
      pr,
      null,
      reason,
      holdFallbackHead(hold, state),
      holdTransitionId(hold),
    );
  }
  return decision.action === "keep"
    ? await keepHold(
        pr,
        labelRead.value,
        decision.reason,
        { hold, state },
        mayReadPrForKeep(code, opts, hold),
      )
    : await releaseHold(pr, labelRead.value, { hold, state });
}

/** Record why the hold stays, on the live head when it may be read; nothing when the live label is already gone. */
async function keepHold(
  pr: string,
  holdLabel: string,
  reason: string,
  { hold, state }: ActiveHold,
  mayRead: boolean,
): Promise<StopCiHold | null> {
  let head = holdFallbackHead(hold, state);
  const snap = mayRead ? await readPrSnapshot(pr, holdLabel) : null;
  if (snap?.ok === true) {
    const racedRelease =
      hold.phase === "releasing" && hold.raceDetected === true;
    if (snap.value.state !== "OPEN" || (!snap.value.held && !racedRelease))
      return null;
    head = snap.value.head;
  }
  return recordKeptHold(pr, holdLabel, reason, head, holdTransitionId(hold));
}

type ReleasingHold = Extract<CiHoldState, { phase: "releasing" }>;

/** Reconcile an interrupted release whose live label is absent without ever mutating a label. */
async function reconcileAbsentReleasing(
  pr: string,
  holdLabel: string,
  hold: ReleasingHold,
  live: PrSnapshot,
): Promise<StopCiHold | null> {
  const timeline = await readHoldTransitions(pr, holdLabel);
  if (!timeline.ok) {
    return recordKeptHold(
      pr,
      holdLabel,
      `could not read the label timeline to reconcile an interrupted CI hold release: ${timeline.failure.reason}`,
      live.head,
      hold.heldEventId,
    );
  }
  const transitions = timeline.value;
  const latest = transitions.at(-1) ?? null;
  const heldIndex = transitions.findIndex((t) => t.id === hold.heldEventId);
  const successor =
    heldIndex >= 0 && transitions.length === heldIndex + 2 ? latest : null;
  if (hold.head === live.head && successor?.event === "unlabeled") {
    await writeCiState(pr, exactReleaseOf(successor, live.head, hold));
    return null;
  }
  const settled = await settleInterruptedRelease(
    pr,
    hold,
    live,
    latest,
    live.head,
    hold.head === live.head,
  );
  if (settled.outcome === "released") return null;
  return recordKeptHold(
    pr,
    holdLabel,
    "an interrupted CI hold release is not visible in the timeline yet",
    live.head,
    hold.heldEventId,
  );
}

/** Release the hold on the live head through the guarded script, or record why it stays. */
async function releaseHold(
  pr: string,
  holdLabel: string,
  { hold, state }: ActiveHold,
): Promise<StopCiHold | null> {
  const transition = holdTransitionId(hold);
  const snap = await readPrSnapshot(pr, holdLabel);
  if (!snap.ok) {
    return recordKeptHold(
      pr,
      holdLabel,
      `could not read the pull request head to release the CI hold: ${snap.failure.reason}`,
      holdFallbackHead(hold, state),
      transition,
    );
  }
  if (snap.value.state !== "OPEN") return null;
  if (driverRuntime.compromised !== "" || driverRuntime.displaced) {
    console.error(
      `drive.ts: ownership moved to another driver — not releasing CI hold '${holdLabel}' on PR #${pr}.`,
    );
    return null;
  }
  if (!snap.value.held) {
    if (hold.phase !== "releasing") return null;
    if (hold.raceDetected !== true)
      return await reconcileAbsentReleasing(pr, holdLabel, hold, snap.value);
  }

  const liveHead = snap.value.head;
  if (transition === null) {
    return recordKeptHold(
      pr,
      holdLabel,
      "the recorded CI hold has no verified label transition to release safely",
      liveHead,
      null,
    );
  }
  const args = [
    "release",
    pr,
    "--expect-head",
    liveHead,
    "--expect-transition",
    transition,
  ];
  const release = await run(scriptArgv(ciHold, args), {
    timeoutSec: ciHoldTimeoutSeconds(),
  });
  logChildStderr(release);
  if (release.code === 0) {
    console.error(
      `drive.ts: released CI hold '${holdLabel}' on PR #${pr} at head ${liveHead} before stopping.`,
    );
    return null;
  }
  if (release.code === 5) return null;
  return recordKeptHold(
    pr,
    holdLabel,
    `guarded CI hold release was not confirmed (${childFailureDetail(release)})`,
    liveHead,
    transition,
  );
}
