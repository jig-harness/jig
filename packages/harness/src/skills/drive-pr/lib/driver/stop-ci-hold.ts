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
 *   - Keep (record the reason and the one guarded release command on the stop
 *     event so the ledger, handoff and status output show both): locks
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
 *     and exact release command without changing the stop's exit code.
 */
import { holdLabelPolicy } from "../../../../../../../plugin/shared/drive/ci-policy.ts";
import {
  isGitSha,
  shellQuote,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import {
  ciHoldTimeoutSeconds,
  run,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import { attempt } from "../../../../../../../plugin/shared/outcome.ts";
import { fencedForgeLimit } from "../../../../../../../plugin/shared/outbound/forge-limit-seen.ts";
import { readPrSnapshot } from "../ci-hold-state.ts";
import { scriptArgv, scriptCommand } from "../scripts.ts";
import { type StopCiHold, stopCiHoldOf } from "../state/events.ts";
import type { CiHoldState, DriveState } from "../state/schema.ts";
import { readStateSnapshot } from "../state/snapshot.ts";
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

/** Decide once whether a stop releases, keeps, or ignores an active CI hold. */
export function stopCiHoldPolicy(input: StopCiHoldInput): StopCiHoldAction {
  if (input.dryRun) return { action: "ignore" };
  if (input.hold === null || input.hold.phase === "released")
    return { action: "ignore" };
  if (
    input.code === DRIVE_EXIT.CONVERGED ||
    input.code === DRIVE_EXIT.PR_NOT_OPEN
  )
    return { action: "ignore" };
  if (
    input.ownershipLost ||
    input.code === DRIVE_EXIT.TAKEN_OVER ||
    input.code === DRIVE_EXIT.SINGLE_INSTANCE_LOCK ||
    input.code === DRIVE_EXIT.DRIVE_HELD_BY_OTHER_WORKTREE
  )
    return { action: "ignore" };
  if (input.locksRetained)
    return {
      action: "keep",
      reason:
        "a pass whose termination could not be witnessed may still act on this pull request",
    };
  if (input.signal)
    return {
      action: "keep",
      reason:
        "the driver was stopped by a signal before it could release the CI hold",
    };
  if (input.rateLimited)
    return {
      action: "keep",
      reason:
        "the forge rate limit is spent, so the drive did not send a CI hold release before the reset",
    };
  if (input.code !== null) {
    const kept = KEEP_REASONS.get(input.code);
    if (kept !== undefined) return { action: "keep", reason: kept };
  }
  if (input.hold.phase === "acquiring")
    return {
      action: "keep",
      reason:
        "the drive could not verify which label transition its interrupted CI hold acquisition created",
    };
  if (input.hold.adopted === true)
    return {
      action: "keep",
      reason:
        "the drive kept an adopted CI hold that was not added by this drive",
    };
  if (input.stopProbe?.state === READY_FAILURE_CI_HOLD)
    return { action: "keep", reason: input.stopProbe.reason };
  if (
    input.stopProbe?.state === "FINAL_CI_FAILURE" &&
    input.stopProbe.reason.startsWith("ci-hold.ts release:")
  )
    return { action: "keep", reason: input.stopProbe.reason };
  return { action: "release" };
}

/** The compare-and-set transition id carried by an active hold, when known. */
export function holdTransitionId(hold: CiHoldState): string | null {
  if (hold.phase === "held") return hold.eventId;
  if (hold.phase === "releasing") return hold.heldEventId;
  return null;
}

/** Best locally-known PR head for a release command when no live read is made. */
export function holdFallbackHead(
  hold: CiHoldState,
  state?: Pick<DriveState, "attemptsHead" | "lastCountedHead">,
): string | null {
  if (state !== undefined && isGitSha(state.attemptsHead))
    return state.attemptsHead;
  if (state !== undefined && isGitSha(state.lastCountedHead))
    return state.lastCountedHead;
  if (hold.phase === "releasing" || hold.phase === "acquiring")
    return hold.head;
  if (hold.phase === "held") return hold.addedAtHead;
  return null;
}

/** The single guarded command that releases a kept CI hold. */
export function releaseHoldCommand(
  pr: string,
  head: string | null,
  transition: string | null,
  releaseScript: string = ciHold,
): string {
  const args = [
    "release",
    pr,
    "--expect-head",
    head ?? "<head>",
    ...(transition === null ? [] : ["--expect-transition", transition]),
  ];
  return `${scriptCommand(releaseScript)} ${args.map(shellQuote).join(" ")}`;
}

function recordKeptHold(
  pr: string,
  label: string | null,
  reason: string,
  head: string | null,
  transition: string | null,
): StopCiHold | null {
  const command = releaseHoldCommand(pr, head, transition);
  const kept = stopCiHoldOf({ reason, command }) ?? null;
  driverRuntime.stopCiHold = kept;
  if (kept !== null) {
    const named = label === null ? "CI hold" : `CI hold '${label}'`;
    console.error(`drive.ts: keeping ${named} on PR #${pr}: ${kept.reason}`);
    console.error(`  Release: ${kept.command}`);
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

/**
 * Settle any active CI hold before recording a stop event. Never throws and
 * never changes the stop's exit code.
 */
export async function settleStopCiHold(
  pr: string,
  code: number | null,
  opts: { dryRun: boolean; locksRetained: boolean; signal: boolean },
): Promise<StopCiHold | null> {
  driverRuntime.stopCiHold = null;
  if (opts.dryRun) return null;

  const stateDir = await peekResolvedStateDir();
  if (stateDir === null) return null;
  const stored = readStateSnapshot(stateDir, pr);
  if (!stored.ok) return null;
  const state = stored.state;
  const hold = state.ciHold;
  if (hold === null || hold.phase === "released") return null;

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

  const transition = holdTransitionId(hold);
  const fallbackHead = holdFallbackHead(hold, state);
  const labelRead = attempt("config", "read ci.hold_label", () =>
    holdLabelPolicy(),
  );
  if (!labelRead.ok || labelRead.value === null) {
    const reason = labelRead.ok
      ? "ci.hold_label is not configured, so the drive cannot release the recorded CI hold"
      : `could not read ci.hold_label configuration: ${labelRead.failure.reason}`;
    return recordKeptHold(pr, null, reason, fallbackHead, transition);
  }
  const holdLabel = labelRead.value;

  if (decision.action === "keep") {
    let head = fallbackHead;
    if (mayReadPrForKeep(code, opts, hold)) {
      const snap = await readPrSnapshot(pr, holdLabel);
      if (snap.ok) {
        if (snap.value.state !== "OPEN" || !snap.value.held) return null;
        head = snap.value.head;
      }
    }
    return recordKeptHold(pr, holdLabel, decision.reason, head, transition);
  }

  const snap = await readPrSnapshot(pr, holdLabel);
  if (!snap.ok) {
    return recordKeptHold(
      pr,
      holdLabel,
      `could not read the pull request head to release the CI hold: ${snap.failure.reason}`,
      fallbackHead,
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

  const liveHead = snap.value.head;
  const args = [
    "release",
    pr,
    "--expect-head",
    liveHead,
    ...(snap.value.held && transition !== null
      ? ["--expect-transition", transition]
      : []),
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
