/** Dispatch bounded repair passes and record quota parking with the same ownership controls as review passes. */
import { stopOnPermission } from "./permission-stop.ts";
import {
  type RepairTask,
  type RepairDispatch,
  passExitDisposition,
  passTimeoutSeconds,
  SINGLE_INSTANCE_LOCK_EXIT,
} from "./settings.ts";

import type { DriveLock } from "./locks.ts";
import { NO_BACKGROUND_TASKS, withRepairPassPrompt } from "../pass-command.ts";

import { refreshAccountIdentityBeforeSpawn } from "./identity.ts";

import { driverRuntime } from "./runtime.ts";
import {
  describe as describeQuota,
  detectQuotaBlock,
  planFor,
  prepareQuotaSpawn,
  type PreparedSpawn,
  type QuotaBlock,
  type QuotaSnapshot,
  reportPreparedQuotaSpawn,
  snapshotQuotaSessions,
} from "../quota/index.ts";
import { resolveAccountIdentity, type AccountIdentity } from "../identity.ts";
import type { RearmPass } from "./rearm.ts";
import type { DriveRoundContext } from "./round-context.ts";
import { parkOnWall, refusedSignIn, wallHeadline } from "./wall-park.ts";

import { DRIVER_REPORT_VARIABLE } from "../../../../shared/driver-report.ts";
import { SESSION_VARIABLE } from "../../../../../../../plugin/shared/launched-session.ts";
import { PASS_GUARD_ENV } from "../../../../../../../plugin/shared/drive-pass-guard.ts";
import {
  cleanupPreparedPass,
  type PreparedRoundPass,
  prepareRoundPass,
  repairRound,
  ROUND_VARIABLE,
  type RoundPassResult,
  runRoundPass,
  withPassRound,
} from "./pass-round.ts";

import { span } from "../../../../../../../plugin/shared/trace.ts";

import { launchOf } from "../../../../../../../plugin/shared/launched-session.ts";
import { clearPassFinish, readPassFinish } from "../state/pass-finish.ts";
import { resolveStateDir } from "../state/store.ts";
import { passAncestors } from "./pass-ancestry.ts";
import {
  currentCgroupNamespace,
  newPassToken,
  PASS_TOKEN_VARIABLE,
  type PendingPass,
  pendingPassCgroup,
  pendingPassStart,
} from "./pass-processes.ts";
import { retainHeldPass, stopHeldPassTasks } from "./held-pass-tasks.ts";

import { finishDriverPassRegistrations, touchLock } from "./lifecycle.ts";

import type { FailingStatus } from "../../../../shared/ci-status.ts";

const DIAGNOSIS_REPORT_VARIABLE = "DRIVE_PR_CI_DIAGNOSIS_REPORT";
const DIAGNOSIS_HEAD_VARIABLE = "DRIVE_PR_CI_DIAGNOSIS_HEAD";
const BACKLOG_KEYS_VARIABLE = "DRIVE_PR_BACKLOG_VERIFY_KEYS";

// `drive.ts` is itself very often launched from inside a live Claude Code
// session (do-item's "Arm the drive" step spawns it in the background), and
// a spawned child inherits that session's env by default — including
// CLAUDECODE, which the `claude` CLI sets to recognize a nested invocation of
// itself. Passed through unchanged to a `claude -p` pass command, that marker
// makes the pass refuse to start as a nested session — silently, after this
// process has already reported the round as running. The pass is a fresh
// top-level session, not a continuation of whatever spawned `drive.ts`, so it
// must not inherit that marker.
export function passEnv(
  task?: { task: RepairTask; detail: string } & RepairCi,
): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CLAUDECODE;
  // A pass is a fresh session: it never inherits the session its driver or
  // the stage that launched it ran in.
  delete env[SESSION_VARIABLE];
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  // The installed runtime hook uses this marker to distinguish an unattended
  // drive pass from a person's own session in the same worktree. Keep it on
  // both review and repair passes; the driver itself never receives it.
  env[PASS_GUARD_ENV] = "1";
  env.JIG_OUTBOUND_CALLER = `pass:drive:${task?.task ?? "review"}:${env.JIG_LAUNCH ?? "manual"}`;
  // A headless pass has no next turn to receive a background task's result.
  Object.assign(env, NO_BACKGROUND_TASKS);
  // DELETED UNCONDITIONALLY FIRST, then set only for a repair pass. An
  // ordinary review round must never inherit a repair task — not from this
  // driver's own environment, and not from an operator who exported one by
  // hand to reproduce something. A review pass that believed it was a
  // CI-repair round would skip triage entirely and leave live findings
  // unanswered, which is the one failure this whole loop exists to prevent.
  delete env.DRIVE_PR_ROUND_TASK;
  delete env.DRIVE_PR_ROUND_TASK_DETAIL;
  delete env.DRIVE_PR_ROUND_FAILED_RUNS;
  delete env.DRIVE_PR_ROUND_FAILED_STATUSES;
  delete env.DRIVE_PR_ROUND_REPAIR_SKILL;
  delete env[DIAGNOSIS_REPORT_VARIABLE];
  delete env[DIAGNOSIS_HEAD_VARIABLE];
  delete env[BACKLOG_KEYS_VARIABLE];
  // The same for the notice of a recovered stop: only the driver that
  // recovered it may say so, and only to the review pass it spawns next.
  delete env.DRIVE_PR_PASS_NOTICE;
  // A pass reads its round from its own spawn (`pass-round.ts`), and the
  // dispatcher's report file is the driver's alone to write.
  delete env[ROUND_VARIABLE];
  delete env[DRIVER_REPORT_VARIABLE];
  if (task !== undefined) Object.assign(env, repairTaskEnv(task));
  return env;
}

/** The variables that tell a repair pass its task and what failed. */
function repairTaskEnv(
  task: { task: RepairTask; detail: string } & RepairCi,
): Record<string, string> {
  const env: Record<string, string> = {
    DRIVE_PR_ROUND_TASK: task.task,
    DRIVE_PR_ROUND_TASK_DETAIL: task.detail,
  };
  const runs = task.failedRuns ?? [];
  if (runs.length > 0) env.DRIVE_PR_ROUND_FAILED_RUNS = runs.join(" ");
  // JSON, one `{context, target_url}` per status: the form
  // `ci.log_command` reads, so a pass can hand an entry on unchanged.
  const statuses = task.failedStatuses ?? [];
  if (statuses.length > 0)
    env.DRIVE_PR_ROUND_FAILED_STATUSES = JSON.stringify(statuses);
  if (task.repairSkill !== undefined)
    env.DRIVE_PR_ROUND_REPAIR_SKILL = task.repairSkill;
  if (task.task === "backlog-verify")
    return {
      ...env,
      [BACKLOG_KEYS_VARIABLE]: task.backlogKeys?.join(" ") ?? "",
    };
  if (task.task !== "ci-diagnose") return env;
  if (task.diagnosisReport !== undefined)
    env[DIAGNOSIS_REPORT_VARIABLE] = task.diagnosisReport;
  if (task.diagnosisHead !== undefined)
    env[DIAGNOSIS_HEAD_VARIABLE] = task.diagnosisHead;
  return env;
}

/** What a `ci-repair` pass is told about the failure beside its detail. */
export interface RepairCi {
  /** The runs it may re-run: `failed-runs.ts`. */
  failedRuns?: readonly number[];
  /** The failing commit statuses and the pages they link to. */
  failedStatuses?: readonly FailingStatus[];
  /** The skill it loads first: `ci.repair_skill`. */
  repairSkill?: string;
  /** The isolated file a diagnosing pass writes after filing its finding. */
  diagnosisReport?: string;
  /** The exact head the diagnosing pass may act on. */
  diagnosisHead?: string;
  /** The fingerprints a backlog verification pass may answer. */
  backlogKeys?: readonly string[];
}

/**
 * Spawn one repair pass and return its exit code.
 *
 * The RAW code, not a collapsed boolean: `guarded-push.ts` exits `5` for
 * `PR_NOT_OPEN` inside the pass, exactly like the ordinary-pass ROUND_READY
 * spawn does, and a caller that only learns "zero or nonzero" cannot tell
 * that apart from an ordinary repair failure — reporting a CI stop or a
 * conflict stop over a PR that already merged or closed, which
 * `passExitDisposition` exists precisely to prevent for the ordinary path.
 * Callers check `=== 5` themselves, mirroring `passExitDisposition`'s own
 * handling rather than duplicating it inside this shared helper.
 *
 * DELIBERATELY NOT the ROUND_READY spawn block. That block carries a review
 * round's whole accounting: the durable round/attempt bumps, the pre-pass
 * Ready record, the stall fingerprint, `--max-rounds`, the reflect-due
 * handoff. None of it describes a repair, and threading a second mode through
 * it would put a conditional on every one of those steps — the shape that
 * makes a state machine unreadable, on the file `references/consistency.md` already names as the
 * highest-churn.
 *
 * What it therefore does NOT get, stated rather than discovered later:
 *
 *   - The result carries a refusal printed by the current provider pass.
 *     Callers can park the drive after settling the repair and its mailbox.
 *   - NO USAGE-WALL HANDLING. A repair pass that dies on a subscription
 *     wall is an ordinary failed pass here, and the caller falls back to the
 *     stop it would have taken anyway. It does not park the drive. That is a
 *     bounded degradation of a path that previously did not exist at all,
 *     never a regression of the quota handling a REVIEW round still gets in
 *     full. The one wall it does read is a refused sign-in
 *     (`signInRefusal`): the pass did no work, so it comes back as not
 *     dispatched, charging no repair budget, and the drive parks as a review
 *     pass would (`QUOTA_PARKED`), for a re-arm once the account is signed
 *     in again or on another account.
 *   - NO DURABLE ROUND ACCOUNTING. A repair is bounded by its in-memory
 *     budget, not by `--max-rounds`; see `ciRepairRounds`'s header.
 *
 * What it does share, because those are about the process tree rather than
 * the round: `detached` so a stop reaches the whole pass tree, `activePass`
 * so the signal handlers can find it, the pass deadline, and a lock touch on
 * the way out.
 */
/**
 * The no-dispatch result a mailbox checkpoint at the spawn boundary hands
 * back — a stop code to exit with, or `resumed` to leave to the caller's
 * loop — or null when the repair may spawn. Its outcome is tagged
 * `dispatched: false` so a caller can never mistake it for the pass's OWN
 * exit code.
 */
function repairSpawnRefusal(
  mailbox: "clear" | "resumed" | number,
): RepairDispatch | null {
  if (typeof mailbox === "number")
    return { dispatched: false, resumed: false, code: mailbox };
  if (mailbox === "resumed") return { dispatched: false, resumed: true };
  return null;
}

/**
 * The no-dispatch result for a repair stopped at the spawn boundary after the
 * mailbox checkpoint, or null when it may spawn. A caller stop comes first
 * and awaits its recording. A preparation refusal comes next: nothing could
 * spawn, so it reports not dispatched, callers charge no repair budget and
 * release any reservation. The refusal was already written to stderr during
 * preparation. The admitted path returns null without yielding.
 */
function repairStopBeforeSpawn(
  stopBeforeSpawn: (() => Promise<number> | null) | undefined,
  passPrepared: PreparedRoundPass,
): Promise<RepairDispatch> | null {
  const stop = stopBeforeSpawn?.();
  if (stop != null)
    return stop.then((code) => ({ dispatched: false, resumed: false, code }));
  if (passPrepared.ok) return null;
  return Promise.resolve({
    dispatched: false,
    resumed: false,
    code: passExitDisposition(passPrepared.result.code).exit,
  });
}

export async function runRepairPass(
  // `string[]`, not `readonly string[]`: `run()`'s own argv parameter is
  // mutable, and widening here would only move the variance error to the call.
  agent: string[],
  // Mutable: the unwitnessed-deadline branch below needs to clear this array
  // in place, the same way the ordinary-pass path clears `held` — see that
  // branch's own comment for why.
  locks: DriveLock[],
  task: RepairTask,
  detail: string,
  // The caller's own checkpoint closure (§ mailboxCheckpoint in `main()`).
  // Passed in rather than re-created here: it closes over `mailboxDir`, `pr`
  // and `pauseMaxSec`, all local to `main()`, and re-checking through the
  // SAME closure keeps this function's own re-check indistinguishable from
  // every other call site's (see this function's own pre-spawn re-check
  // below for why one is needed here at all).
  mailboxCheckpoint: DriveRoundContext["mailboxCheckpoint"],
  // What a `ci-repair` pass is told beside its detail.
  ci: RepairCi = {},
  deadlineSec: number | (() => number) = passTimeoutSeconds(),
  stopBeforeSpawn?: () => Promise<number> | null,
  rearm: RearmPass = { agent },
): Promise<RepairDispatch> {
  // One more refresh, immediately before THIS spawn — not only at the PRIOR
  // pass's exit, below: the only other call in this function ran AFTER
  // `run()` returned, so the very FIRST repair pass of a drive got no
  // pre-spawn read at all — a file-backed login change landing between
  // dispatch and this spawn stayed stale for that pass's whole life, while
  // active-pass gating suppressed the heartbeat's own retries throughout.
  // Same pattern as the ordinary-pass spawn site's own pre-spawn call.
  const preSpawnSynced = await refreshAccountIdentityBeforeSpawn(locks, agent);
  if (driverRuntime.compromised !== "") {
    console.error(
      `drive.ts: the ${driverRuntime.compromised} lock was recovered by another driver — not starting a repair pass.`,
    );
    return {
      dispatched: false,
      resumed: false,
      code: SINGLE_INSTANCE_LOCK_EXIT,
    };
  }
  if (!preSpawnSynced) {
    console.error(
      "  the account-identity claim rewrite did not land before the repair pass — proceeding with a possibly-stale display; the heartbeat retries once this pass exits.",
    );
  }
  // Read the pass's round before checking dispatch authorization.
  const pr = process.env.DRIVE_PR_TARGET ?? "";
  const round = await repairRound(pr);
  // A finish record from an earlier pass at the same round must not answer
  // for this one, exactly as a review pass retires its predecessor's record.
  const stateDir = await resolveStateDir();
  clearPassFinish(stateDir, pr);
  const env = withPassRound(passEnv({ task, detail, ...ci }), round);
  // Everything the pass starts inherits it, so a task a held pass leaves
  // running can be found before the round runs again.
  env[PASS_TOKEN_VARIABLE] = newPassToken();
  // Route documented repair passes through drive-pr: it gates the dispatched
  // task before loading any task-specific repair guidance.
  const repairAgent = withRepairPassPrompt(agent, {
    task,
    pr,
    ...(ci.repairSkill === undefined ? {} : { repairSkill: ci.repairSkill }),
  });
  // Reuse the Claude session argument handling without applying quota
  // accounting to repairs.
  const prepared = prepareQuotaSpawn(repairAgent, env);
  reportPreparedQuotaSpawn(repairAgent, prepared);
  // The repair pass is prepared — harness argv and the pass-guard shims,
  // whose installation probes git synchronously — BEFORE the checkpoint
  // below: while a probe blocks, the event loop can process no heartbeat,
  // takeover notification or directive, so an install placed after the
  // checkpoint would let a claim revoked or a directive posted during its
  // probes still spawn the pass. Prepared first, the checkpoint below
  // stays the last await before an admitted spawn.
  const passPrepared = prepareRoundPass(prepared?.argv ?? repairAgent, {
    env: prepared?.env ?? env,
  });
  let res: RoundPassResult;
  let handle: (typeof driverRuntime)["activePass"] = null;
  // Assigned inside the try below, immediately before the spawn, and read
  // only on paths that pass through it; the assertion stands for that order.
  let identity!: ReturnType<typeof resolveAccountIdentity>;
  let preexisting!: ReturnType<typeof snapshotQuotaSessions>;
  let passStartedAt!: ReturnType<typeof Temporal.Now.instant>;
  // Where the pass's descendants are looked for; the spawn fills in its pid.
  const spawned = repairPassIdentity(env);
  try {
    // Walked before the checkpoint, as a review pass's is: the walk covers
    // every vendor's session tree synchronously and can block for seconds.
    preexisting = snapshotQuotaSessions();
    // Rechecked after the preparation, whose identity refresh is itself an
    // await a directive or takeover can land during.
    const blocked = repairSpawnRefusal(
      await mailboxCheckpoint({ beforePass: true }),
    );
    if (blocked !== null) return blocked;
    // Only a refusal awaits its recording. The admitted path spawns without
    // yielding after the mailbox checkpoint.
    const refused = repairStopBeforeSpawn(stopBeforeSpawn, passPrepared);
    if (refused !== null) return await refused;
    identity = resolveAccountIdentity(agent);
    const resolvedDeadlineSec =
      typeof deadlineSec === "function" ? deadlineSec() : deadlineSec;
    passStartedAt = Temporal.Now.instant();
    res = await span("pass", { kind: "repair" }, () =>
      runRoundPass(
        passPrepared,
        { round },
        {
          env: prepared?.env ?? env,
          ...(resolvedDeadlineSec > 0
            ? { timeoutSec: resolvedDeadlineSec }
            : {}),
          onSpawn: (spawnedHandle) => {
            spawned.pgid = spawnedHandle.pid;
            spawned.start = pendingPassStart(spawnedHandle.pid);
          },
        },
      ),
    );
    // Captured before `activePass` is cleared, same as the ordinary-pass
    // path's own `passHandle` — see its comment for why this has to happen
    // here rather than reading `activePass` again below.
    handle = driverRuntime.activePass;
  } finally {
    // The pass is spawned (or the dispatch refused before it); the shims
    // `prepareRoundPass` installed are this dispatch's to remove. Idempotent
    // with `runRoundPass`'s own cleanup, which runs when the pass ends.
    cleanupPreparedPass(passPrepared);
  }
  const registrationsDone = await finishDriverPassRegistrations(locks);
  driverRuntime.activePass = null;
  if (!registrationsDone)
    return {
      dispatched: true,
      code: 1,
      timedOut: false,
      pushHeld: false,
      // Cleanup could not be confirmed and the locks were dropped.
      unwitnessed: true,
      postPassMailboxExit: null,
    };
  // Mirror the ordinary-pass path's PASS_DEADLINE handling: re-poll the
  // witnessed-termination check before this driver's own exit handler
  // releases its locks (see `unwitnessedRepairTimeout` for the state that
  // check exists to prevent).
  const unwitnessed = await unwitnessedRepairTimeout(res, handle, locks);
  if (unwitnessed !== null) return unwitnessed;
  for (const lock of locks) touchLock(lock);
  await refreshIdentityAfterRepair(locks, agent);
  // A pass refused its account's sign-in did no work: it is reported as not
  // dispatched, so no caller charges its budget, and the drive parks on the
  // account rather than stopping on the pull request.
  const signedOut = await stopIfSignInRefused(
    res,
    task,
    { since: passStartedAt, snapshot: preexisting, prepared },
    {
      pr,
      ...rearm,
      identity,
      mailboxCheckpoint,
    },
  );
  if (signedOut !== null)
    return { dispatched: false, resumed: false, code: signedOut };
  // A directive sent WHILE this repair pass ran must still be honored before
  // its result is reported — the same gap the ordinary-pass path had at its
  // own post-pass point. `clear`/`resumed` both leave `postPassMailboxExit`
  // null: the pass already ran, so the caller reports its real result either
  // way, once it has committed the budget this confirmed dispatch earned.
  const mailboxAfterRepairPass = await mailboxCheckpoint();
  const pushHeld = repairPushHeld(stateDir, pr, round, res);
  const heldTasksLeft = await unstoppedHeldTasks(
    pushHeld,
    spawned,
    task,
    res,
    locks,
  );
  if (heldTasksLeft !== null) return heldTasksLeft;
  return {
    dispatched: true,
    code: res.code,
    timedOut: res.timedOut,
    pushHeld,
    providerWall: res.providerWall,
    providerTransportReset: res.providerTransportReset,
    providerIdentity: identity,
    permissionRequest: res.permissionRequest,
    postPassMailboxExit:
      typeof mailboxAfterRepairPass === "number"
        ? mailboxAfterRepairPass
        : null,
    ...(await repairPermissionStop(
      res,
      round,
      mailboxAfterRepairPass,
      identity,
    )),
  };
}

/**
 * The dispatch result for a repair pass whose deadline kill could not be
 * witnessed, or null when termination was witnessed (or the pass never
 * timed out). `run` resolving once its own SIGKILL escalation FIRES is
 * proof a signal was SENT, not that the process group is actually GONE —
 * a descendant in uninterruptible sleep, or one that escaped the group,
 * can outlive it. A live repair descendant under a released lock is the
 * exact two-drivers-one-tree state those locks exist to prevent; the
 * ordinary path does the same witness via `passHandle.stop()` re-joining
 * the memoised wait `RunHandle.stop()` performs.
 */
/** Whether this pass's launch- and round-bound finish record reports `PUSH_HELD`; a driver timeout outranks it. */
function repairPushHeld(
  stateDir: string,
  pr: string,
  round: number,
  res: RoundPassResult,
): boolean {
  if (res.timedOut) return false;
  const launch = launchOf(process.env) ?? "";
  return readPassFinish(stateDir, pr, launch, round)?.state === "PUSH_HELD";
}

/** Where a repair pass's descendants are looked for, before its spawn. */
function repairPassIdentity(env: NodeJS.ProcessEnv): PendingPass {
  const ancestors = passAncestors();
  const cgroup = pendingPassCgroup();
  const cgroupNamespace = currentCgroupNamespace();
  return {
    token: env[PASS_TOKEN_VARIABLE] ?? "",
    pgid: undefined,
    start: undefined,
    ...(ancestors === undefined ? {} : { ancestors }),
    ...(cgroup === undefined ? {} : { cgroup }),
    ...(cgroupNamespace === undefined ? {} : { cgroupNamespace }),
  };
}

/**
 * A held pass is retried, so what it left running is stopped, witnessed,
 * before the next pass can share the tree or a hold timeout drop the locks.
 * The dispatch to report when a task could not be witnessed gone (the locks
 * are kept, with the pass recorded for the next driver), or `null`.
 */
async function unstoppedHeldTasks(
  pushHeld: boolean,
  spawned: PendingPass,
  task: string,
  res: RoundPassResult,
  locks: DriveLock[],
): Promise<RepairDispatch | null> {
  if (!pushHeld) return null;
  const unstopped = await stopHeldPassTasks(spawned, task);
  if (unstopped === null) return null;
  if ((await retainHeldPass(locks, spawned, unstopped)) === "gone") {
    console.error("  They are gone now.");
    return null;
  }
  driverRuntime.retainedPassStop = true;
  console.error(
    `  They could NOT be witnessed gone (${unstopped}). NOT releasing this drive's locks: a live task under a released lock could go on writing the tree. Stop them, then re-arm.`,
  );
  locks.length = 0;
  return {
    dispatched: true,
    code: res.code === 0 ? 1 : res.code,
    timedOut: false,
    pushHeld: false,
    unwitnessed: true,
    postPassMailboxExit: null,
  };
}

async function unwitnessedRepairTimeout(
  res: RoundPassResult,
  handle: (typeof driverRuntime)["activePass"],
  locks: DriveLock[],
): Promise<RepairDispatch | null> {
  if (!res.timedOut || handle === null || (await handle.stop())) return null;
  console.error(
    "  the repair pass hit its deadline and its termination could NOT be witnessed — some descendant may still be running.",
  );
  console.error(
    "  NOT releasing this drive's locks: a live pass under a released lock is the",
  );
  console.error(
    "  exact two-drivers-one-tree state they exist to prevent. Confirm the tree is",
  );
  console.error(
    "  actually gone, then re-arm: the next drive recovers a lock whose driver has exited.",
  );
  locks.length = 0;
  // No post-pass checkpoint here: termination could not be witnessed, so
  // a descendant may still be running — this return must stay quick
  // rather than risk blocking on a pause wait against a tree in that
  // state.
  return {
    dispatched: true,
    code: res.code,
    timedOut: true,
    pushHeld: false,
    unwitnessed: true,
    postPassMailboxExit: null,
  };
}

async function repairPermissionStop(
  pass: RoundPassResult,
  round: number,
  mailbox: number | "resumed" | "clear",
  identity: AccountIdentity,
): Promise<{ postPassStop?: number }> {
  if (
    typeof mailbox === "number" ||
    driverRuntime.compromised !== "" ||
    pass.code === 5 ||
    pass.providerWall !== null ||
    pass.permissionRequest === null
  )
    return {};
  return {
    postPassStop: await stopOnPermission(
      pass.permissionRequest,
      round,
      identity,
    ),
  };
}

/** The refused sign-in a failed repair pass met — the startup credential refusal it printed, else its own transcript's — read at `now`; `null` for any other failure. */
function signInRefusal(
  since: Temporal.Instant,
  snapshot: QuotaSnapshot,
  prepared: PreparedSpawn | null,
  streamWall: QuotaBlock | null,
): { block: QuotaBlock; now: Temporal.Instant } | null {
  const now = Temporal.Now.instant();
  // A harness with no transcript wall reader (`opencode`) reports its refusal
  // on the pass's own output instead; the observer marks the one that came
  // before every model turn (`atStartup`), which is the same rule the
  // transcript readers apply below.
  if (
    streamWall !== null &&
    refusedSignIn(streamWall) &&
    streamWall.atStartup === true
  )
    return { block: streamWall, now };
  const block = detectQuotaBlock(
    {
      cwd: process.cwd(),
      since,
      now,
      preexistingSessions: snapshot.files,
      preexistingTranscripts: snapshot.transcripts,
      ...(prepared !== null ? { correlation: prepared.correlation } : {}),
    },
    snapshot.truncatedByVendor,
  );
  // Only a refusal before the pass's first model turn left the tree as it
  // was; a later one, a provider's refused credential included, stays an
  // ordinary failed pass whose stop settles what it left.
  return block !== null && refusedSignIn(block) && block.atStartup === true
    ? { block, now }
    : null;
}

/**
 * Stop the drive on a repair pass's refused sign-in, uncharged: the exit it
 * stops with, or `null` when the pass succeeded, was killed at its deadline,
 * lost its lock, or failed for any other reason.
 */
async function stopIfSignInRefused(
  res: { code: number; timedOut: boolean; providerWall?: QuotaBlock | null },
  task: RepairTask,
  spawned: {
    since: Temporal.Instant;
    snapshot: QuotaSnapshot;
    prepared: PreparedSpawn | null;
  },
  stop: Parameters<typeof parkOnWall>[2],
): Promise<number | null> {
  if (res.code === 0 || res.timedOut || driverRuntime.compromised !== "")
    return null;
  const refusal = signInRefusal(
    spawned.since,
    spawned.snapshot,
    spawned.prepared,
    res.providerWall ?? null,
  );
  if (refusal === null) return null;
  const { block, now } = refusal;
  console.error(wallHeadline(block, `the ${task} pass`));
  console.error(`  ${describeQuota(block)}`);
  console.error(`  evidence read from ${block.source}`);
  console.error(
    "  The pass did no work, so it is not charged to the repair budget.",
  );
  const plan = planFor(block, now);
  return await parkOnWall(
    block,
    plan.action === "stop"
      ? plan.why
      : "a refused sign-in is not slept through",
    stop,
  );
}

/**
 * The account-identity refresh after a repair pass, as the ordinary pass
 * takes it after its own.
 */
async function refreshIdentityAfterRepair(
  locks: DriveLock[],
  agent: string[],
): Promise<void> {
  // Mirror the ordinary-pass path's post-pass refresh, bounded retry
  // included: `activePass` is already `null` (above), which is the exact
  // window a file-backed login change during THIS repair pass needs closed
  // before the next spawn — the CI-repair budget (default 2) lets the loop
  // re-gate and dispatch a second repair pass well inside one heartbeat
  // interval, same as the ordinary path's own back-to-back-spawn risk. A
  // bare, unretried call here left a merely-transient rewrite failure
  // unretried right up to that next spawn — see
  // `refreshAccountIdentityBeforeSpawn`'s own header. Its `compromised` side
  // effect is picked up by both call sites' existing
  // `if (compromised !== '')` check immediately after this returns —
  // there is nothing further to do with it here.
  const identitySynced = await refreshAccountIdentityBeforeSpawn(locks, agent);
  if (driverRuntime.compromised === "" && !identitySynced) {
    // Not a takeover — an ordinary, still-unresolved transient failure
    // after every retry. Proceeding anyway, same posture as the
    // ordinary-pass spawn: the heartbeat resumes retrying once this repair
    // pass's caller reaches its own next tick, and a repair pass must not
    // stall over a DISPLAY value.
    console.error(
      "  the account-identity claim rewrite did not land after the repair pass — proceeding with a possibly-stale display; the heartbeat retries before the next spawn.",
    );
  }
}
