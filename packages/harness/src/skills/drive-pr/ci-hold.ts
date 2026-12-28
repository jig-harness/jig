#!/usr/bin/env bun
import { failFinalCiRead } from "./lib/driver/failure-kind.ts";
import { parseCiHoldArgs } from "./lib/ci-hold-args.ts";
import {
  requiredFailurePush,
  resolveUnobservedHold,
} from "./lib/ci-hold-unobserved.ts";
import { refuseRace, releaseHeldLabel } from "./lib/ci-hold-release.ts";

/**
 * Own the repository's temporary CI-hold label (`ci.hold_label`). The GitHub
 * timeline event id is the compare-and-set token: the drive removes only the
 * transition it recorded. The label is a CI cost setting, not a signal to the
 * drive, so a live label the drive holds no record of (one an earlier run
 * lost track of, a dead drive left, or anyone else added) is adopted
 * (`adopted`), never a reason to stop. A repository without a hold label has nothing to
 * own: `ensure`, `release` and `rollback` print `disabled` and succeed, and
 * `final-ready` proves the required checks on the exact head directly.
 *
 * Usage:
 *   ci-hold.ts ensure [PR] --expect-head SHA
 *   ci-hold.ts release [PR] --expect-head SHA [--expect-transition ID]
 *   ci-hold.ts rollback [PR] --expect-head SHA
 *   ci-hold.ts final-ready [PR] --expect-head SHA [--require-success]
 *
 * `--require-success` requires completed checks to succeed, for final-ready only.
 *
 * `ensure`'s stdout outcomes are listed in `lib/ci-hold-unobserved.ts`.
 */

import {
  checkRunWatermark,
  completedHoldPrecondition,
  type LabelTransition,
  mayMutateHold,
  mutationProven,
  ownsHeldTransition,
} from "./lib/ci-hold.ts";
import { finalReady } from "./lib/ci-hold-final-ready.ts";
import {
  type CiPolicy,
  ciPolicy,
  holdLabelPolicy,
} from "../../../../../plugin/shared/drive/ci-policy.ts";
import {
  fail,
  isDigits,
  isGitSha,
  runMain,
} from "../../../../../plugin/shared/drive/cli.ts";
import {
  ghCall,
  git,
  gitCallTimeoutSeconds,
  resolvePr,
} from "../../../../../plugin/shared/drive/proc.ts";
import {
  assertRemoteMutationAllowed,
  resolveFenceContext,
} from "./lib/state/lease.ts";
import { lockHeartbeatMs } from "./lib/state/lock.ts";
import {
  adopt,
  confirmLiveHold,
  exactReleaseOf,
  headWatermark,
  readCiState,
  type HoldReadFailure,
  readBeforeMutation,
  readHoldTransitions,
  readPrSnapshot,
  releasedBy,
  settleInterruptedRelease,
  transitionAfter,
  valueOrNull,
  writeCiState,
  checkRunsRead,
} from "./lib/ci-hold-state.ts";
import { listingStopExit } from "./lib/ci-proof.ts";
import type { ListingCutShort } from "./lib/paged-read.ts";
import { type CiHoldState, LEGACY_CI_HOLD_LABEL } from "./lib/state/schema.ts";
import { currentIso } from "../../../../../plugin/shared/time.ts";

let policy: CiPolicy = {
  requiredChecks: [],
  requiredApps: new Map(),
  derived: false,
  holdLabel: null,
};

function holdLabel(): string {
  if (policy.holdLabel === null)
    fail(1, "ci-hold: no hold label is configured (ci.hold_label)");
  return policy.holdLabel;
}

function usage(): never {
  fail(
    2,
    "usage: ci-hold.ts ensure|release|rollback|final-ready [PR] --expect-head SHA",
  );
}

const snapshot = async (pr: string) =>
  valueOrNull(await readPrSnapshot(pr, policy.holdLabel));

const transitions = async (pr: string) =>
  valueOrNull(await readHoldTransitions(pr, holdLabel()));

/**
 * A check-runs listing cut short: its reason on stderr, its pages on stdout
 * for the driver's stop record, and the drive's own exit for it.
 */
function listingStop(cut: ListingCutShort): number {
  console.error(`ci-hold: ${cut.reason}`);
  return listingStopExit(cut.pagesRead);
}

/** A forge that was not reached is retried later; an answer that does not read stops. */
function unread(failure: HoldReadFailure): number {
  if (failure.code === "malformed")
    failFinalCiRead(`ci-hold: ${failure.reason}`);
  console.error(`ci-hold: ${failure.reason}; retrying later`);
  return 4;
}

const latestOf = (values: readonly LabelTransition[]): LabelTransition | null =>
  values.at(-1) ?? null;

type ReleasingState = Extract<CiHoldState, { phase: "releasing" }>;

/** Where the transitions after `previousId` begin, or null when it is not in the timeline. */
function firstIndexAfter(
  values: readonly LabelTransition[],
  previousId: string | null,
): number | null {
  if (previousId === null) return 0;
  const index = values.findIndex((transition) => transition.id === previousId);
  return index < 0 ? null : index + 1;
}

function exactSuccessor(
  values: readonly LabelTransition[],
  previousId: string | null,
): LabelTransition | null {
  const start = firstIndexAfter(values, previousId);
  return start !== null && values.length === start + 1
    ? (values.at(-1) ?? null)
    : null;
}

function transitionsFollowing(
  values: readonly LabelTransition[],
  previousId: string | null,
): LabelTransition[] | null {
  const start = firstIndexAfter(values, previousId);
  return start === null ? null : values.slice(start);
}

/** The label transition a recorded hold names, if its phase names one. */
function recordedTransitionId(recorded: CiHoldState | null): string | null {
  if (recorded === null) return null;
  if (recorded.phase === "acquiring") return recorded.previousEventId;
  if (recorded.phase === "releasing") return recorded.heldEventId;
  return recorded.eventId;
}

/**
 * The recorded hold must be a transition of the configured label. A
 * renamed `ci.hold_label` would otherwise read the new label's empty
 * timeline, acquire it, and overwrite the record that authorizes removing
 * the old one. An interrupted first acquisition names no transition, so it
 * is matched on the label it recorded; one recorded before the label was
 * configurable added `LEGACY_CI_HOLD_LABEL`.
 */
async function assertRecordedHoldMatchesLabel(
  pr: string,
): Promise<number | null> {
  const recorded = await readCiState(pr);
  const recordedId = recordedTransitionId(recorded);
  if (recorded === null) return null;
  const renamed = `if ci.hold_label was renamed, configure the label it was recorded under until this drive converges and releases it`;
  if (recorded.phase === "acquiring") {
    const label = recorded.label ?? LEGACY_CI_HOLD_LABEL;
    if (label !== holdLabel())
      fail(
        1,
        `ci-hold: the CI hold acquisition recorded for this PR adds '${label}', not '${holdLabel()}'; ${renamed}`,
      );
  }
  if (recordedId === null) return null;
  const read = await readHoldTransitions(pr, holdLabel());
  if (!read.ok) return unread(read.failure);
  const timeline = read.value;
  if (!timeline.some((transition) => transition.id === recordedId))
    fail(
      1,
      `ci-hold: the CI hold recorded for this PR is not a '${holdLabel()}' transition; ${renamed}`,
    );
  return null;
}

async function localHeadMatches(expectedPushHead: string): Promise<boolean> {
  const local = await git(["rev-parse", "HEAD"], {
    stderr: "ignore",
    timeoutSec: gitCallTimeoutSeconds(),
  });
  if (local.code !== 0 || local.stdout.trim() !== expectedPushHead) {
    console.error(
      `ci-hold: local HEAD is ${local.stdout.trim() || "<unreadable>"}, not expected push head ${expectedPushHead}`,
    );
    return false;
  }
  return true;
}

async function ensure(pr: string, expectedPushHead: string): Promise<number> {
  if (!(await localHeadMatches(expectedPushHead))) return 4;
  const live = await snapshot(pr);
  if (live === null) fail(1, "ci-hold: cannot read the PR state");
  if (live.state !== "OPEN") return 5;
  const head = live.head;
  if (!isGitSha(head)) fail(1, "ci-hold: PR head is unreadable");
  let persisted = await readCiState(pr);
  const timeline = await transitions(pr);
  if (timeline === null) fail(1, "ci-hold: cannot read the label timeline");
  const latest = latestOf(timeline);

  if (persisted?.phase === "releasing") {
    const raceRecovery = await reconcileRacedRelease(
      pr,
      persisted,
      holdLabel(),
      (failure) => unreadDuringReleasingState(failure, persisted),
    );
    if (raceRecovery !== null) return raceRecovery;
    const successor = exactSuccessor(timeline, persisted.heldEventId);
    if (!live.held && successor?.event === "unlabeled") {
      await writeCiState(pr, exactReleaseOf(successor, head, persisted));
      console.error(
        "ci-hold: recovered an interrupted completed release; waiting for its full CI before another hold can be acquired",
      );
      return 4;
    }
    const settled = await settleInterruptedRelease(
      pr,
      persisted,
      live,
      latest,
      head,
      true,
    );
    if (settled.outcome === "released") {
      console.error(
        "ci-hold: recovered an interrupted release with intervening transitions; waiting for fresh full CI",
      );
      return 4;
    }
    if (settled.outcome === "invisible") {
      console.error(
        "ci-hold: interrupted release is not visible in the timeline yet; retrying later",
      );
      return 4;
    }
    persisted = settled.outcome === "held" ? settled.persisted : null;
  }

  if (persisted?.phase === "acquiring") {
    const afterIntent = transitionsFollowing(
      timeline,
      persisted.previousEventId,
    );
    const successor = afterIntent?.length === 1 ? afterIntent[0] : null;
    if (
      live.held &&
      successor?.event === "labeled" &&
      successor.actor === persisted.actor
    ) {
      await writeCiState(pr, {
        phase: "held",
        eventId: successor.id,
        addedAtHead: persisted.head,
        actor: successor.actor,
        createdAt: successor.createdAt,
        checkRunWatermark: persisted.checkRunWatermark,
      });
      process.stdout.write("owned\n");
      return 0;
    }
    if (!live.held && (latest?.id ?? null) === persisted.previousEventId) {
      // The process stopped after recording intent but before GitHub applied
      // the mutation. Clearing and retrying under the same remote fence is
      // safe because the timeline proves nothing intervened.
      await writeCiState(pr, null);
      persisted = null;
    } else if (
      !live.held &&
      latest?.event === "unlabeled" &&
      (afterIntent?.length ?? 0) > 0
    ) {
      // Our add may have landed before another actor removed it. Ownership
      // is no longer attributable, but treating the newest removal as an
      // external release avoids a permanent refusal: all required checks
      // must start after this event before ensure may acquire again.
      await writeCiState(
        pr,
        releasedBy(latest, head, persisted.checkRunWatermark, "external"),
      );
      console.error(
        "ci-hold: recovered an interrupted acquisition followed by an external removal; waiting for fresh full CI",
      );
      return 4;
    } else if (
      afterIntent === null ||
      afterIntent.length > 0 ||
      (!live.held && successor === null)
    ) {
      // Ownership of the interrupted acquisition cannot be proven: drop the
      // record, so a live label is adopted below and an absent one acquired.
      await writeCiState(pr, null);
      persisted = null;
    } else {
      console.error(
        `ci-hold: interrupted label acquisition is not visible in the timeline yet; retrying later`,
      );
      return 4;
    }
  }

  if (live.held)
    return await confirmLiveHold(pr, head, persisted, latest, holdLabel());

  if (
    latest?.event === "unlabeled" &&
    !(
      persisted?.phase === "released" &&
      persisted.head === head &&
      persisted.eventId === latest.id
    )
  ) {
    // An absent label plus its newest removal is sufficient to establish an
    // external-release certificate even when no local ownership survived.
    // CAS ownership is needed to REMOVE a live label, not to acknowledge an
    // already-absent one. Requiring every check to start after this event is
    // the conservative path back to acquisition.
    persisted = {
      phase: "released",
      eventId: latest.id,
      head,
      actor: latest.actor,
      createdAt: latest.createdAt,
      checkRunWatermark:
        persisted?.phase === "held" ? persisted.checkRunWatermark : 0,
      source: "external",
    };
    await writeCiState(pr, persisted);
  }

  const listed = await checkRunsRead(head);
  if (listed.cutShort !== null) return listingStop(listed.cutShort);
  const runs = valueOrNull(listed.runs);
  if (runs === null) fail(1, "ci-hold: cannot read check-runs");
  const watermark =
    persisted?.phase === "released" &&
    persisted.head === head &&
    persisted.eventId === latest?.id
      ? persisted.checkRunWatermark
      : 0;
  const strictAfter =
    persisted?.phase === "released" && persisted.source === "external";
  const observed = completedHoldPrecondition(
    runs,
    policy.requiredChecks,
    head,
    latest,
    watermark,
    strictAfter,
    policy.requiredApps,
  );
  if (!observed)
    return resolveUnobservedHold(pr, head, {
      required: policy.requiredChecks,
      apps: policy.requiredApps,
      runs,
      latest,
      ...(latest?.event === "unlabeled"
        ? { floor: { after: latest.createdAt, watermark, strictAfter } }
        : {}),
    });
  // A completed failure meets the hold precondition (a failure is a completed
  // run), so the hold must not be acquired over it: the push replaces a head
  // that can no longer pass, where a hold would wait on a final CI that never
  // goes green.
  const unheld = await requiredFailurePush(
    runs,
    policy.requiredChecks,
    head,
    policy.requiredApps,
  );
  if (unheld !== null) return unheld;
  // Refresh immediately before the mutation while the PR-wide mutation fence
  // is held. A same-login human action through another client remains an API
  // limitation; any observable intervening transition is refused below.
  const before = await readBeforeMutation(pr, policy.holdLabel);
  if (!before.ok) return unread(before.failure);
  const { login, live: beforeLive, timeline: beforeTimeline } = before.value;
  if (
    !mayMutateHold(beforeLive, head, false) ||
    latestOf(beforeTimeline)?.id !== latest?.id
  )
    return 4;
  const beforeId = latestOf(beforeTimeline)?.id ?? "";
  const preHoldWatermark = checkRunWatermark(runs, head);
  if (preHoldWatermark === null)
    fail(1, "ci-hold: cannot establish the pre-hold check-run watermark");
  await writeCiState(pr, {
    phase: "acquiring",
    previousEventId: beforeId === "" ? null : beforeId,
    label: holdLabel(),
    head,
    actor: login,
    createdAt: currentIso(),
    checkRunWatermark: preHoldWatermark,
  });
  const add = await ghCall(["pr", "edit", pr, "--add-label", holdLabel()]);
  const mutation = valueOrNull(
    await transitionAfter(pr, holdLabel(), beforeId, "labeled", login),
  );
  const confirmed = await snapshot(pr);
  if (mutation?.intervening === true) {
    await writeCiState(pr, null);
    console.error(
      `ci-hold: another '${holdLabel()}' transition raced label acquisition; leaving the live label untouched and refusing ownership`,
    );
    return 4;
  }
  if (
    !mutationProven(
      add.code,
      mutation?.event ?? null,
      confirmed !== null &&
        confirmed.state === "OPEN" &&
        confirmed.head === head &&
        confirmed.held &&
        mutation?.intervening === false,
    )
  ) {
    fail(
      1,
      `ci-hold: add-label exited ${add.code}, and the mutation could not be proven on the unchanged open head; refusing to record or later remove it`,
    );
  }
  if (mutation === null) fail(1, "ci-hold: labelled transition disappeared");
  await writeCiState(pr, {
    phase: "held",
    eventId: mutation.event.id,
    addedAtHead: head,
    actor: mutation.event.actor,
    createdAt: mutation.event.createdAt,
    checkRunWatermark: preHoldWatermark,
  });
  process.stdout.write("added\n");
  return 0;
}

function unreadDuringReleasingState(
  failure: HoldReadFailure,
  persisted: CiHoldState | null,
): number {
  const code = unread(failure);
  if (persisted?.phase === "releasing")
    process.stdout.write("release-proof-pending\n");
  return code;
}

async function release(
  pr: string,
  head: string,
  expectedTransition?: string,
): Promise<number> {
  let persisted = await readCiState(pr);
  const unreadDuringReleaseRecovery = (failure: HoldReadFailure): number =>
    unreadDuringReleasingState(failure, persisted);
  // Nothing has changed yet, so a forge timing out here is retried later.
  const read = await readPrSnapshot(pr, policy.holdLabel);
  if (!read.ok) return unreadDuringReleaseRecovery(read.failure);
  const live = read.value;
  if (live.state !== "OPEN") return 5;
  if (live.head !== head) return 4;
  const timeline = await readHoldTransitions(pr, holdLabel());
  if (!timeline.ok) return unreadDuringReleaseRecovery(timeline.failure);
  const initialTimeline = timeline.value;
  const latest = latestOf(initialTimeline);
  if (
    expectedTransition !== undefined &&
    (!live.held ||
      latest?.event !== "labeled" ||
      latest.id !== expectedTransition)
  ) {
    console.error(
      "ci-hold: diagnosed CI hold transition changed; diagnose again before releasing",
    );
    return 4;
  }

  if (persisted?.phase === "releasing") {
    if (persisted.raceDetected === true)
      return refuseRace(
        pr,
        head,
        persisted.actor,
        holdLabel(),
        () => transitions(pr),
        ghCall,
        unreadDuringReleaseRecovery,
        persisted,
      );
    const successor = exactSuccessor(initialTimeline, persisted.heldEventId);
    if (
      !live.held &&
      persisted.head === head &&
      successor?.event === "unlabeled"
    ) {
      await writeCiState(pr, exactReleaseOf(successor, head, persisted));
      process.stdout.write("removed\n");
      return 0;
    }
    const settled = await settleInterruptedRelease(
      pr,
      persisted,
      live,
      latest,
      head,
      persisted.head === head,
    );
    if (settled.outcome === "released") {
      process.stdout.write("absent\n");
      return 0;
    }
    if (settled.outcome === "invisible") {
      console.error(
        `ci-hold: interrupted label release is not visible in the timeline yet; retrying later`,
      );
      return 4;
    }
    persisted = settled.outcome === "held" ? settled.persisted : null;
  }

  if (!live.held) {
    if (
      persisted?.phase === "released" &&
      persisted.head === head &&
      persisted.eventId === latest?.id
    ) {
      process.stdout.write("released\n");
      return 0;
    }
    if (latest?.event === "unlabeled") {
      // The absent label and newest removal establish an external release
      // even if local ownership was lost or never existed. No pre-event
      // watermark is available, so every required check must start after it.
      await writeCiState(pr, releasedBy(latest, head, 0, "external"));
      process.stdout.write("absent\n");
      return 0;
    }
    await writeCiState(pr, null);
    process.stdout.write("absent\n");
    return 0;
  }

  if (!ownsHeldTransition(persisted, latest)) {
    persisted = await adopt(pr, head, latest, holdLabel());
    if (persisted === null) {
      await writeCiState(pr, null);
      console.error(
        `ci-hold: '${holdLabel()}' is present but the timeline does not show it being added yet; retrying later`,
      );
      return 4;
    }
  }
  if (persisted === null || persisted.phase !== "held") return 4;

  const before = await readBeforeMutation(pr, policy.holdLabel);
  if (!before.ok) return unread(before.failure);
  const { login, live: heldLive, timeline: heldTimeline } = before.value;
  if (
    !mayMutateHold(heldLive, head, true) ||
    (expectedTransition !== undefined &&
      latestOf(heldTimeline)?.id !== expectedTransition) ||
    !ownsHeldTransition(persisted, latestOf(heldTimeline))
  )
    return 4;
  const watermarkRead = await headWatermark(head, "before the unlabel");
  if (!watermarkRead.ok)
    return "cutShort" in watermarkRead
      ? listingStop(watermarkRead.cutShort)
      : unread(watermarkRead.failure);
  const watermark = watermarkRead.value;
  if (watermark === null) {
    console.error(
      "ci-hold: no check run is registered on this head yet; retrying later",
    );
    return 4;
  }
  const releasing: ReleasingState = {
    phase: "releasing",
    adopted: persisted.adopted === true,
    heldEventId: persisted.eventId,
    addedAtHead: persisted.addedAtHead,
    heldActor: persisted.actor,
    heldCreatedAt: persisted.createdAt,
    head,
    actor: login,
    createdAt: currentIso(),
    checkRunWatermark: watermark,
  };
  await writeCiState(pr, releasing);
  persisted = releasing;
  return releaseHeldLabel(
    pr,
    head,
    releasing,
    login,
    holdLabel(),
    () => transitions(pr),
    ghCall,
    unreadDuringReleaseRecovery,
  );
}

async function rollback(pr: string, expectedPushHead: string): Promise<number> {
  const persisted = await readCiState(pr);
  const live = await snapshot(pr);
  if (live === null) fail(1, "ci-hold: cannot read the PR state");
  if (live.state !== "OPEN") return 5;
  // A nonzero push can be a lost response after the ref update. Never remove
  // the hold when the expected pushed head is already live: the intermediate
  // synchronize run must stay suppressed until the normal convergence path.
  if (live.head === expectedPushHead) return 4;
  if (
    persisted?.phase !== "held" ||
    persisted.adopted === true ||
    live.head !== persisted.addedAtHead ||
    !live.held
  )
    return 4;
  const timeline = await transitions(pr);
  if (timeline === null) fail(1, "ci-hold: cannot read the label timeline");
  if (!ownsHeldTransition(persisted, latestOf(timeline))) return 4;
  return release(pr, live.head);
}

function releaseProofPending(command: string, releasing: boolean): boolean {
  return (command === "ensure" || command === "release") && releasing;
}

async function checkRecordedHold(
  pr: string,
  command: string,
): Promise<number | null> {
  if (policy.holdLabel === null) return null;
  // A successful removal can leave the durable record in `releasing` while
  // the timeline proof is temporarily unreadable. Keep that retry signal
  // across the recovery check below: otherwise a second transient timeline
  // failure loses the disposition that lets the convergence loop retry.
  const releasing = isReleasing(await readCiState(pr));
  const unreadable = await assertRecordedHoldMatchesLabel(pr);
  if (unreadable === null) return null;
  if (releaseProofPending(command, releasing))
    process.stdout.write("release-proof-pending\n");
  return unreadable;
}

function isReleasing(recorded: CiHoldState | null): boolean {
  return recorded?.phase === "releasing";
}

async function reconcileRacedRelease(
  pr: string,
  recorded: CiHoldState | null,
  label: string,
  onUnread: (failure: HoldReadFailure) => number,
): Promise<number | null> {
  if (recorded?.phase !== "releasing" || recorded.raceDetected !== true)
    return null;
  return refuseRace(
    pr,
    // This record names the remote head the interrupted release observed.
    // A command can name a local, not-yet-pushed head, which is not the head
    // on which a replacement label must be restored.
    recorded.head,
    recorded.actor,
    label,
    () => transitions(pr),
    ghCall,
    onUnread,
    recorded,
  );
}

// The fence's lifetime brackets every mutation outcome.
async function runMutationCommand(
  command: "ensure" | "release" | "rollback",
  pr: string,
  head: string,
  expectedTransition?: string,
): Promise<number> {
  const fence = await resolveFenceContext("ci-hold.ts");
  const remoteLock =
    fence === null
      ? null
      : await assertRemoteMutationAllowed(fence, pr, "ci-hold.ts");
  const heartbeat =
    remoteLock === null
      ? null
      : setInterval(() => remoteLock.touch(), lockHeartbeatMs());
  try {
    const recorded = await readCiState(pr);
    const unreadable = await checkRecordedHold(pr, command);
    if (unreadable !== null) return unreadable;
    const raceRecovery = await reconcileRacedRelease(
      pr,
      recorded,
      holdLabel() ?? LEGACY_CI_HOLD_LABEL,
      (failure) => unreadDuringReleasingState(failure, recorded),
    );
    if (raceRecovery !== null) return raceRecovery;
    if (command === "ensure") return await ensure(pr, head);
    if (command === "rollback") return await rollback(pr, head);
    return await release(pr, head, expectedTransition);
  } finally {
    if (heartbeat !== null) clearInterval(heartbeat);
    remoteLock?.release();
    remoteLock?.dispose();
  }
}

export async function main(): Promise<number> {
  const {
    command,
    pr: requested,
    head,
    requireSuccess,
    mergedFrom,
    expectedTransition,
  } = parseCiHoldArgs(process.argv.slice(2), usage);
  const pr = await resolvePr(requested);
  if (!isDigits(pr) || !isGitSha(head)) usage();
  const configError = (error: unknown): never =>
    fail(
      1,
      `ci-hold: ${error instanceof Error ? error.message : String(error)}`,
    );
  let holdLabel: string | null = null;
  try {
    holdLabel = holdLabelPolicy();
  } catch (error) {
    configError(error);
  }
  if (holdLabel === null) {
    // A hold an earlier drive recorded under a configuration that had one
    // may still own a live label: refusing beats leaving it on a PR whose
    // workflows keep skipping their jobs.
    const recorded = await readCiState(pr);
    if (recorded !== null && recorded.phase !== "released")
      fail(
        1,
        "ci-hold: this PR has a CI hold label recorded by an earlier drive, but ci.hold_label is not configured; configure ci.hold_label (and ci.required_checks) again with the label that drive used, 'ci:hold' before release 0.5.0, so that the drive can release it",
      );
    if (command !== "final-ready") {
      // No hold label: intermediate pushes run normal CI and there is no
      // label to acquire, release or roll back.
      process.stdout.write("disabled\n");
      return 0;
    }
  }
  try {
    policy = await ciPolicy(pr);
  } catch (error) {
    configError(error);
  }
  if (command === "ensure" || command === "release" || command === "rollback")
    return runMutationCommand(command, pr, head, expectedTransition);
  const unreadable = await checkRecordedHold(pr, command);
  if (unreadable !== null) return unreadable;
  return finalReady(policy, pr, head, requireSuccess, mergedFrom);
}

if (import.meta.main) runMain("ci-hold.ts", main);
