/**
 * The ledger's last word: what a driver writes of its own end, on every path
 * that ends it.
 *
 * | The drive ends | Its ledger |
 * | --- | --- |
 * | returned exit | stopped, naming the exit |
 * | thrown refusal or crash the process survives | stopped, naming none |
 * | catchable signal, the pass tree seen to end | stopped, naming none, within `SIGNAL_STOP_MS` |
 * | locks kept, since a pass may still act | running, saying so (`retained`), and a kept CI hold |
 * | another clone took the drive over | left alone: it is the successor's |
 *
 * A stop that could not be written (a spent forge limit, a full disk) keeps
 * its exit on this host's driver record, and the next recovery publishes it
 * (`../ledger-stop.ts`, which `drives.ts --stop` and `--doctor` run). A driver that
 * ends with no word at all (a kill, a lost host) is read from its missed
 * beats.
 */
import { duringShutdown } from "../../../../../../../plugin/shared/cleanup.ts";
import { failureText } from "../../../../shared/failure-text.ts";
import {
  type ForgeLimit,
  fenceOnForgeLimit,
} from "../../../../../../../plugin/shared/outbound/forge-limit-seen.ts";
import { stopKey } from "../../../../shared/pr-labels/blocked.ts";
import { currentMs, parseMs } from "../../../../../../../plugin/shared/time.ts";
import { STALL_THRESHOLD_MIN_DEFAULT } from "../doctor.ts";
import {
  forgetPendingExit,
  forgetRetained,
  rememberPendingExit,
  rememberRetained,
  removeDriverRecord,
} from "../ledger-stop.ts";
import {
  type StallReasons,
  type StopFinish,
  stopFinishOf,
} from "../state/events.ts";
import {
  LEDGER_DRIVER_ENV,
  type LedgerDriverEnv,
  ledgerDriverFromEnv,
} from "../state/ledger-mirror.ts";
import { personStopFor } from "../state/person-stop.ts";
import { resolveStateDir } from "../state/store.ts";
import { probeStopOf } from "../status/probe-stop.ts";
import { DRIVE_EXIT } from "../status/terminal-states.ts";
import {
  type ConvergedRecheck,
  liveRecheck,
  stopAfterConvergedLabel,
} from "./converged-ci-live.ts";
import type { Ownership } from "./converged-ci.ts";
import { stopFinalCi } from "./failure-stop.ts";
import { stopOnLimit } from "./forge-limit-wait.ts";
import { startLedgerBeat } from "./ledger-beat.ts";
import {
  afterHandoff,
  writeRetainedHandoff,
  writeStoppedHandoff,
} from "./ledger-handoff.ts";
import {
  ledgerIsOurs,
  ledgerOwnership,
  ledgerRenewal,
  mirrorNow,
} from "./ledger.ts";
import type { DriveLock } from "./locks.ts";
import { readDriveState, recordDriveEvent } from "./rearm.ts";
import { driverRuntime, noSettlement } from "./runtime.ts";
import { CHECK_RUNS_UNREADABLE_EXIT, TAKEN_OVER_EXIT } from "./settings.ts";
import { type DriveLabelWrite, labelDrive } from "./state-labels.ts";
import { settleStopCiHold } from "./stop-ci-hold.ts";

/** How many times to attempt the final stop after the converged CI watch. */
const CONVERGED_STOP_ATTEMPTS = 3;

/**
 * How long a driver that a signal ends may take over its last ledger write,
 * well inside the grace `drives.ts --stop` gives it. Past it the driver
 * exits, and the recovery publishes the stop.
 */
const SIGNAL_STOP_MS = 10_000;
/** How many times that write is tried within it: a repeated signal cancels the forge call in flight. */
const SIGNAL_STOP_ATTEMPTS = 3;

/** How far a driver's last ledger write has come; `stopping` and `retaining` name the exit the driver ends with. */
type LastWrite =
  | { at: "open" | "done" }
  | { at: "stopping" | "retaining"; exit: number | null };

/** Why a ledger is left running by a driver that ended: what its readers are told. */
const RETAINED =
  "a pass whose end it could not witness may still act on this pull request";

/**
 * What follows the stopped ledger's write: a write that landed, or one the
 * guards refused (nothing left to write), drops the driver record; any other
 * exit, `LEDGER_NOT_WRITTEN_EXIT` included, keeps it, as the recovery's only
 * evidence once the locks are released. Only a ledger this driver wrote gets
 * its state label, best effort.
 */
async function afterStopWrite(
  pr: string,
  handoff: number,
  code: number | null,
  started: string,
  dropRecord: () => Promise<void>,
  pending: boolean,
): Promise<StopWrite> {
  const next = afterHandoff(handoff);
  if (next === "unwritten") return { written: false, limit: null };
  if (next === "label") {
    const { value: leavesPending, limit } = await fenceOnForgeLimit(() =>
      stopLabelLeavesPending(pr, code, started, pending),
    );
    if (limit !== null || leavesPending) return { written: false, limit };
  }
  await dropRecord();
  return { written: true, limit: null };
}

type StopWrite = { written: boolean; limit: ForgeLimit | null };

/** Whether a stop-label write leaves a pending converged exit for recovery. */
async function stopLabelLeavesPending(
  pr: string,
  code: number | null,
  started: string,
  pending: boolean,
): Promise<boolean> {
  const stoppedByPerson =
    personStopFor(await resolveStateDir(), pr, started).personStop !==
    undefined;
  if (pending && code === DRIVE_EXIT.CONVERGED && !stoppedByPerson)
    return false;
  let unreadable = false;
  const label = await labelStop(pr, code, started, async () => {
    const owner = await ledgerOwnership(pr);
    unreadable ||= owner === "unreadable";
    return owner === "ours";
  });
  // A missing projection can mean either a confirmed successor owns the
  // ledger, or that the label operation itself was unavailable. Keep the
  // pending exit for the latter so recovery can retry the publication.
  return (
    pending &&
    (unreadable ||
      label?.write.outcome === "refused" ||
      (label === null && (await ledgerOwnership(pr)) !== "lost"))
  );
}

async function labelStop(
  pr: string,
  code: number | null,
  started: string,
  stillOurs: () => Promise<boolean> = () => ledgerIsOurs(pr),
): Promise<DriveLabelWrite | null> {
  return labelDrive(
    pr,
    async () => {
      const state = await readDriveState(pr);
      return {
        stopped: code,
        byPerson:
          personStopFor(await resolveStateDir(), pr, started).personStop !==
          undefined,
        verifiedSha: state?.verifiedSha ?? "",
        stop: stopKey(started, state?.rounds ?? 0),
        parks: state?.parked ?? [],
      };
    },
    undefined,
    stillOurs,
  );
}

/** Wait for good once a signal ends the driver: its own last write (`settleOnSignal`) settles the drive, and the shutdown coordinator exits. */
async function unlessSignalled(): Promise<void> {
  if (driverRuntime.driverShuttingDown)
    await new Promise<never>(() => {
      // The shutdown coordinator owns process exit.
    });
}

async function settleConvergedStop(
  pr: string,
  started: string,
  recheck: ConvergedRecheck,
  dropRecord: () => Promise<void>,
  writeStop: (code: number | null, attempts?: number) => Promise<StopWrite>,
): Promise<number> {
  let renewedAt = Number.NEGATIVE_INFINITY;
  const renew = ledgerRenewal(pr, (written) => {
    renewedAt = written ? performance.now() : Number.NEGATIVE_INFINITY;
  });
  const owned = async (): Promise<Ownership> => {
    const owner = await ledgerOwnership(pr);
    return owner === "ours" &&
      performance.now() - renewedAt >= STALL_THRESHOLD_MIN_DEFAULT * 60_000
      ? "unreadable"
      : owner;
  };
  const initial = await fenceOnForgeLimit(async () => {
    await renew();
    return owned();
  });
  let ownership = initial.value;
  let finalExit =
    initial.limit === null
      ? null
      : stopOnLimit(
          pr,
          initial.limit,
          "the converged stop's lease check met the limit",
        );
  if (initial.limit === null && ownership === "ours") {
    const watched = await stopAfterConvergedLabel(
      pr,
      () =>
        labelStop(
          pr,
          DRIVE_EXIT.CONVERGED,
          started,
          async () => (await owned()) === "ours",
        ),
      recheck,
      owned,
      renew,
    );
    finalExit = watched.exit;
    ownership = watched.ownership;
  }
  // A read the signal cancelled says nothing of CI or of who owns the drive.
  await unlessSignalled();
  if (ownership === "lost") {
    await dropRecord();
    return TAKEN_OVER_EXIT;
  }
  finalExit ??= stopFinalCi(
    "read drive ownership before converged CI",
    "the drive's ownership could not be verified",
    "read",
  );
  rememberPendingExit(await resolveStateDir(), pr, started, finalExit);
  const { written, limit } = await writeStop(
    finalExit,
    CONVERGED_STOP_ATTEMPTS,
  );
  if (limit !== null) return DRIVE_EXIT.FORGE_RATE_LIMITED;
  return written || finalExit === DRIVE_EXIT.FORGE_RATE_LIMITED
    ? finalExit
    : DRIVE_EXIT.INDETERMINATE;
}

/**
 * The driver's last ledger write, however the drive's code ends it:
 * `done(code)` on a returned exit, the dispose on a thrown refusal or a crash
 * (its exit unknown here, so none is named), and the signal handler through
 * `driverRuntime.settleOnSignal` on a signal. Written once; not at all after
 * `TAKEN_OVER`, when the ledger is the successor's. The beat runs from here
 * until that write starts.
 *
 * A signal that finds a person's stop on the driver's record, its pass tree
 * seen to end, writes nothing:
 * `drives.ts --stop` sent it, and publishes that stop with its reason once
 * the driver is gone (`lib/ledger-stop.ts`).
 *
 * While the drive retains its locks (`held` emptied: a pass whose termination
 * was not witnessed may still act) its ledger keeps naming this driver
 * running, and says why. It declares no beat, so no other clone takes the
 * drive over before the long window, and the driver record stays unmarked,
 * so no recovery marks it stopped either.
 *
 * A stop labelled `converged` watches the head's CI before publishing its
 * final stop. The drive holds its locks and keeps beating while it watches
 * the runs the label write can start (`converged-ci-live.ts`). When those
 * runs leave CI unsettled after their one re-run, the stop is settled as
 * `HITL_PARKED` (`INDETERMINATE` when the park could not be recorded).
 */
export function ledgerSettlement(
  pr: string,
  held: readonly DriveLock[],
  dryRun = false,
  recheck: ConvergedRecheck = liveRecheck,
): AsyncDisposable & {
  done(code: number): Promise<number>;
} {
  let settled = false;
  /** Set once a signal takes over settlement, so a write it cut off leaves it be. */
  let signalled = false;
  /** How far the last write has come, for a signal that cuts it short. */
  let last: LastWrite = { at: "open" };
  const beat = startLedgerBeat(pr, () => mirrorNow(pr, true));
  // Taken over, the driver variable is gone; the record still names it.
  const started = ledgerDriverFromEnv()?.started ?? "";
  const dropRecord = async (): Promise<void> => {
    if (started !== "")
      removeDriverRecord(await resolveStateDir(), pr, started, true);
  };
  /** Another clone has the drive: this driver no longer writes the ledger, which is the successor's. */
  const standDown = async (): Promise<number> => {
    last = { at: "done" };
    await beat.stop();
    delete process.env[LEDGER_DRIVER_ENV];
    await dropRecord();
    return TAKEN_OVER_EXIT;
  };
  /** Keep the liveness fault as the stop even if projecting it meets a forge limit. */
  const settleScanStop = async (
    code: number | null,
  ): Promise<number | null> => {
    const { written } = await writeStop(code, 2);
    if (!written)
      console.error(
        `ledger: PR #${pr}'s scan stop could not be published. Re-arm with drive.ts from the original clone once its process check clears.`,
      );
    return code;
  };
  const settleOrdinaryStop = async (
    code: number | null,
  ): Promise<number | null> => {
    const { limit } = await writeStop(code);
    return limit === null ? code : DRIVE_EXIT.FORGE_RATE_LIMITED;
  };
  const settle = async (code: number | null): Promise<number | null> => {
    if (settled) return code;
    settled = true;
    await unlessSignalled();
    if (code === TAKEN_OVER_EXIT || driverRuntime.displaced)
      return await standDown();
    const locksRetained = driverRuntime.retainedPassStop || held.length === 0;
    await settleStopCiHold(pr, code, { dryRun, locksRetained, signal: false });
    await unlessSignalled();
    if (driverRuntime.retainedPassStop) return await settleScanStop(code);
    const driver = ledgerDriverFromEnv();
    if (driver !== null && held.length === 0) {
      last = { at: "retaining", exit: code };
      await beat.stop();
      await leaveRunning(pr, driver, () => recordKeptHold(code));
      last = { at: "done" };
      return code;
    }
    if (code !== DRIVE_EXIT.CONVERGED || driver === null)
      return await settleOrdinaryStop(code);

    return await settleConvergedStop(
      pr,
      started,
      recheck,
      dropRecord,
      writeStop,
    );
  };

  /** Record stop `code` in the drive state, then the stopped ledger (up to `attempts` writes) and its label. */
  const recordStop = (code: number | null) =>
    // The exit goes into the state before the ledger's last write, which
    // mirrors the state's events: an unknown exit names none in the driver
    // record, so a report reading the ledger falls back to those events, and
    // the previous run's stop must not be the last of them. A dry run (no
    // ledger driver either) records nothing. An unrecorded stop writes no
    // ledger and keeps the record: the recovery (`lib/ledger-stop.ts`)
    // records the stop and then writes the ledger, in that order.
    dryRun ||
    recordDriveEvent(
      pr,
      "stop",
      String(code ?? "unknown"),
      {
        ...driverRuntime.stopLeftWork,
        ...(code === DRIVE_EXIT.REVIEWER_FAILED
          ? driverRuntime.reviewerFailure
          : null),
      },
      code === CHECK_RUNS_UNREADABLE_EXIT
        ? driverRuntime.stopListingPages
        : null,
      driverRuntime.stopLimitedUntil,
      driverRuntime.stopProbe?.code === code
        ? probeStopOf(driverRuntime.stopProbe)
        : null,
      ...stallStopDetails(code),
      driverRuntime.stopCiHold,
    );

  /**
   * Record the CI hold a driver that keeps its locks leaves behind. Its ledger
   * stays running, so this stop event is the only place the reason survives
   * the process; without a kept hold it records nothing.
   */
  const recordKeptHold = async (code: number | null): Promise<void> => {
    if (driverRuntime.stopCiHold === null || (await recordStop(code))) return;
    console.error(
      `ledger: PR #${pr}'s kept CI hold is not in the drive state: its stop could not be recorded.`,
    );
  };

  const recordProjectionLimit = async (
    limit: ForgeLimit,
  ): Promise<StopWrite> => {
    const priorReset = parseMs(driverRuntime.stopLimitedUntil ?? "");
    if (driverRuntime.retainedPassStop || priorReset >= limit.until)
      return { written: false, limit };
    const limited = stopOnLimit(
      pr,
      limit,
      "a read during stopped-ledger settlement met the limit",
    );
    rememberPendingExit(await resolveStateDir(), pr, started, limited);
    await recordStop(limited);
    return { written: false, limit };
  };

  /** Keep a stop's exit on this host when its ledger write did not land, for the next recovery to publish. */
  const keepForRecovery = async (code: number | null): Promise<void> => {
    if (code === null) return;
    try {
      rememberPendingExit(await resolveStateDir(), pr, started, code);
    } catch (error) {
      console.error(
        `ledger: PR #${pr}'s exit ${code} could not be kept on this host (${failureText(error)}); the recovery will publish its stop without naming it.`,
      );
    }
  };

  const writeStop = async (
    code: number | null,
    attempts = 1,
  ): Promise<StopWrite> => {
    last = { at: "stopping", exit: code };
    await beat.stop();
    const result = await writeStopOnce(code, attempts);
    last = { at: "done" };
    // A signal that cut this write off settles the ledger itself, or keeps
    // the exit for the recovery when its own last write does not land.
    if (!result.written && result.limit === null && !signalled)
      await keepForRecovery(code);
    return result;
  };

  const writeStopOnce = async (
    code: number | null,
    attempts: number,
  ): Promise<StopWrite> => {
    const driver = ledgerDriverFromEnv();
    const recorded = await recordStop(code);
    if (driver === null) return { written: true, limit: null };
    if (!recorded) {
      console.error(
        `ledger: PR #${pr}'s ledger is left naming this driver running: its stop is not in the drive state, so the recovery writes both.`,
      );
      return { written: false, limit: null };
    }
    if (
      attempts > 1 &&
      code === DRIVE_EXIT.FORGE_RATE_LIMITED &&
      parseMs(driverRuntime.stopLimitedUntil ?? "") > currentMs()
    )
      return { written: false, limit: null };
    const { handoff, limit } = await writeStoppedHandoff(
      pr,
      driver,
      code,
      attempts,
    );
    if (limit !== null) return recordProjectionLimit(limit);
    const result = await afterStopWrite(
      pr,
      handoff,
      code,
      started,
      dropRecord,
      attempts > 1,
    );
    if (result.limit !== null) return recordProjectionLimit(result.limit);
    return result;
  };

  /** The last write of a driver a signal ends; see `SIGNAL_STOP_MS`. */
  const settleOnSignal = async (witnessed: boolean): Promise<void> => {
    const cut = last;
    last = { at: "done" };
    settled = true;
    signalled = true;
    if (cut.at === "done") return;
    // A stop being written was cut off by the shutdown: its exit stays on
    // this host unless the signal's own last write below publishes the stop.
    if (cut.at === "stopping") await keepForRecovery(cut.exit);
    await beat.stop();
    const driver = ledgerDriverFromEnv();
    if (driver === null || driverRuntime.displaced) return;
    // Locks given up before the signal stay so, whatever it saw end.
    if (!witnessed || held.length === 0 || cut.at === "retaining") {
      const code = cut.at === "retaining" ? cut.exit : null;
      return await leaveRunning(pr, driver, async () => {
        const kept = { dryRun, locksRetained: true, signal: true };
        await settleStopCiHold(pr, code, kept);
        await recordKeptHold(code);
      });
    }
    const { personStop } = personStopFor(await resolveStateDir(), pr, started);
    if (personStop !== undefined) return;
    await settleStopCiHold(pr, null, {
      dryRun,
      locksRetained: false,
      signal: true,
    });
    let recorded = await recordStop(null);
    for (let n = 1; n < SIGNAL_STOP_ATTEMPTS && !recorded; n++)
      recorded = await recordStop(null);
    if (!recorded) return;
    const { handoff, limit } = await writeStoppedHandoff(
      pr,
      driver,
      null,
      SIGNAL_STOP_ATTEMPTS,
    );
    if (limit !== null) return;
    // The record stays, so a person's stop that lands now is still published.
    const keepRecord = () => Promise.resolve();
    await afterStopWrite(pr, handoff, null, started, keepRecord, false);
    // The signal's stop names no exit; an exit kept from the write it cut
    // off is owed by no recovery once this stop has landed.
    if (cut.at === "stopping" && afterHandoff(handoff) === "label")
      forgetPendingExit(await resolveStateDir(), pr, started);
  };
  driverRuntime.settleOnSignal = (witnessed) =>
    withinMs(
      pr,
      duringShutdown(() => settleOnSignal(witnessed)),
      SIGNAL_STOP_MS,
    );

  return {
    async done(code: number): Promise<number> {
      return (await settle(code)) ?? code;
    },
    async [Symbol.asyncDispose](): Promise<void> {
      await settle(null);
      driverRuntime.settleOnSignal = noSettlement;
    },
  };
}

/** Wait for `work`, PR `pr`'s last write, but no longer than `ms`; one that is late or fails is reported, never thrown. */
async function withinMs(
  pr: string,
  work: Promise<void>,
  ms: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(
      () => resolve(`it was not written within ${ms / 1000} seconds`),
      ms,
    );
  });
  const missed = await Promise.race([work.then(() => "", failureText), late]);
  clearTimeout(timer);
  if (missed !== "")
    console.error(
      `ledger: PR #${pr}'s ledger may still name this driver running (${missed}); the next recovery publishes the stop.`,
    );
}

/** Keep or drop the retained decision on this host, reporting a local failure without refusing the ledger write; returns whether the keep was saved. */
function updateRetained(
  stateDir: string,
  pr: string,
  started: string | undefined,
  keep: boolean,
): boolean {
  if (started === undefined) return false;
  try {
    if (keep) return rememberRetained(stateDir, pr, started, RETAINED);
    forgetRetained(stateDir, pr, started);
    return true;
  } catch (error) {
    console.error(
      `ledger: PR #${pr}'s retained decision could not be ${keep ? "saved" : "dropped"} on this host (${failureText(error)}).`,
    );
    return false;
  }
}

/** Tell the ledger's readers that this driver ended and kept its locks, and, through `recordKeptHold`, any CI hold it kept. */
async function leaveRunning(
  pr: string,
  driver: LedgerDriverEnv,
  recordKeptHold: () => Promise<void>,
): Promise<void> {
  const stateDir = await resolveStateDir();
  // Kept on this host before the attempt, so the decision survives a write
  // that does not land: the next `--stop` or `--doctor` publishes it.
  const saved = updateRetained(stateDir, pr, driver.started, true);
  try {
    await recordKeptHold();
  } catch (error) {
    console.error(
      `ledger: PR #${pr}'s kept CI hold could not be recorded (${failureText(error)}); still publishing the retained ledger.`,
    );
  }
  const code = await writeRetainedHandoff(pr, driver, RETAINED);
  const next = afterHandoff(code);
  if (next === "refused") {
    updateRetained(stateDir, pr, driver.started, false);
    console.error(
      `ledger: PR #${pr}'s locks are retained, since its pass may still act; its ledger is not this driver's to write now.`,
    );
    return;
  }
  if (next === "label") updateRetained(stateDir, pr, driver.started, false);
  if (next === "unwritten" && !saved) {
    console.error(
      `ledger: PR #${pr}'s ledger is left naming this driver running: its locks are retained, so its pass may still act; its retained decision was saved neither on this host nor on the ledger, so the ledger keeps its beat window and another clone may take it over while its pass may still act.`,
    );
    return;
  }
  console.error(
    `ledger: PR #${pr}'s ledger is left naming this driver running: its locks are retained, so its pass may still act${next === "unwritten" ? " (the ledger could not be told so; its retained decision is kept for the next --stop or --doctor)" : ""}.`,
  );
}

/** What a stall's stop event records of its passes (their shared finish, their tally); neither for any other stop. */
function stallStopDetails(
  code: number | null,
): [StopFinish | null, StallReasons | null] {
  if (code !== DRIVE_EXIT.STALLED) return [null, null];
  return [
    stopFinishOf(driverRuntime.stallFinish) ?? null,
    driverRuntime.stallReasons,
  ];
}
