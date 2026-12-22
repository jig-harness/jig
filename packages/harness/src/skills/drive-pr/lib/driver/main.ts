/** Validate driver options, acquire ownership and keep its resources alive through the round loop. */
import { scriptArgv } from "../scripts.ts";
import {
  fail,
  isDigits,
  shellQuote,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import { parseDriverOptions, applyPassTimeout } from "./options.ts";
import { exportThreadScope } from "../thread-scope.ts";

import {
  resolveMaxRounds,
  resolveHandoffAt,
  resolvePassDeadlineRetries,
  resolvePassTransportRetries,
  UNSUPPORTED_CLI_EXIT,
} from "./settings.ts";

import {
  type MarkReady,
  prPolicy,
} from "../../../../../../../plugin/shared/drive/pr-policy.ts";

import {
  resolvePr,
  git,
  gitCallTimeoutSeconds,
  gitIdentityEnv,
  run,
  helperTimeoutSeconds,
} from "../../../../../../../plugin/shared/drive/proc.ts";

import { resolveStateDir, worktreeLockName } from "../state/store.ts";

import { resolveMailboxDir } from "../state/mailbox.ts";

import { join } from "node:path";

import { startDriverLog } from "./log.ts";

import { resolveAccountIdentity } from "../identity.ts";

import type { ClaimDiag } from "../claim.ts";

import {
  type DriveLock,
  acquireAfterPendingPass,
  prLockName,
  release,
} from "./locks.ts";
import { markDriverRecordReleased } from "../ledger-stop.ts";

import { startDriverObservation } from "../driver-observation.ts";
import { installDriverLifecycle, createDriverRegistry } from "./lifecycle.ts";

import {
  nextDriverGeneration,
  watchImmediateStop,
} from "../state/mailbox-stop.ts";

import { registerCleanup } from "../../../../../../../plugin/shared/cleanup.ts";

import { passLaunchEnv } from "../../../../../../../plugin/shared/launched-session.ts";
import {
  applyTargetedChecks,
  exportTargetedChecks,
} from "./targeted-checks.ts";

import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { driverRuntime } from "./runtime.ts";
import { driverExceptionExit, settleOwnedDrive } from "./failure-stop.ts";

import { startHeartbeat } from "./identity.ts";

import { stateDirIdentityToken } from "../state/lease.ts";
import { dbPathFor, driveDb } from "../state/db.ts";

import { captureIntentChain, driveTs } from "./paths.ts";
import { runDriveState } from "../state/client.ts";

import { runDriverRounds } from "./rounds.ts";

import { attachForDrive } from "../attach.ts";
import { attachForgeLimit } from "./forge-limit-stop.ts";
import { mailboxCheckpointOrExit } from "./mailbox.ts";
import { ignoreDriveContext } from "../context-ignore.ts";

import { clearPassRetries } from "./restart.ts";
import { roundBudget } from "./rearm-budget.ts";

import {
  decideTakeover,
  explainingRefusal,
  holdTreeAroundTakeover,
} from "./takeover.ts";

import { pickUpDrive } from "./takeover-complete.ts";
import { stopPickup } from "./stop-pickup.ts";

import {
  armCommand,
  quotaRefusal,
  readDriveState,
  type RearmPass,
  type RearmRouting,
} from "./rearm.ts";
import { announcePolicyBase } from "./policy-base.ts";

import { armLedger, ledgerIdentity, publishStartup } from "./ledger.ts";
import { ledgerSettlement } from "./ledger-settlement.ts";

import { cardAfterDrive } from "./orca-card.ts";
import { writeClosingReport } from "./closing-report.ts";

import {
  type EffectivePass,
  effectivePassAt,
  PassModelUsageError,
  passStage,
  ROUTING_STAGE_ENV,
  passCommandNamesModel,
  passModelLine,
  withoutModel,
} from "../pass-model.ts";

import {
  type EffectivePassArgs,
  effectivePassArgs,
  PassArgsUsageError,
  permissionLine,
} from "../pass-args.ts";

import type { DriveState } from "../state/schema.ts";
import { currentIso } from "../../../../../../../plugin/shared/time.ts";

/**
 * Refuse a PR that is not a canonical number. Digits, checked here rather
 * than at the three places it lands: it is interpolated into a `new RegExp`,
 * so a metacharacter — `drive.ts '('` — throws a SyntaxError instead of a
 * usage error; and it is exported as $DRIVE_PR_TARGET, where drive-status.ts
 * and guarded-push.ts compare it as a string and refuse for a less obvious
 * reason. Canonical before anything is keyed by it: `042` is PR 42 to GitHub,
 * so a raw `042` would write #42's log under a second name beside a live #42
 * driver's.
 * Refused rather than rewritten, because the pass names the PR in its own
 * argv and drive-status.ts compares that against $DRIVE_PR_TARGET verbatim.
 */
/**
 * Release a lock the driver still holds. Releasing the PR's marks the
 * driver record released first: the evidence `drives.ts` needs to mark the
 * ledger stopped, which a lock retained over an unwitnessed pass never gives.
 */
function releaseHeld(
  lock: DriveLock,
  prLock: DriveLock,
  pr: string,
  started: string,
): void {
  if (lock === prLock) markDriverRecordReleased(lock.stateDir, pr, started);
  release(lock);
}

function requireCanonicalPr(pr: string): void {
  if (!isDigits(pr))
    fail(UNSUPPORTED_CLI_EXIT, `drive.ts: PR must be a number (got '${pr}')`);
  const canonicalPr = BigInt(pr).toString();
  if (canonicalPr !== pr)
    fail(
      UNSUPPORTED_CLI_EXIT,
      `drive.ts: write PR #${canonicalPr} as ${canonicalPr} (got '${pr}')`,
    );
}

/**
 * The drive state read again once this driver holds the locks, and the
 * re-arm admission repeated against it: the read before the locks only
 * refuses early, and a holder that stopped since (a quota wall recorded, a
 * park added) changed what is admitted. An unreadable state refuses here:
 * picking the drive up without it would skip the answers a re-arm kept, and
 * the next completed pass would clear them unread.
 */
async function stateUnderLocks(
  pr: string,
  agent: string[],
  windowReopened: boolean,
  routing?: RearmRouting,
): Promise<DriveState | number> {
  const state = await readDriveState(pr);
  if (state === null)
    return fail(
      1,
      `drive.ts: cannot read PR #${pr}'s drive state now that its locks are held; refusing to pick the drive up without it`,
    );
  return quotaRefusal(state, agent, windowReopened, routing) ?? state;
}

/** What `main` learns of the drive as it starts, for what follows its end. */
interface DriveContext {
  pr: string;
  dryRun: boolean;
  /** The drive's state directory, once resolved; empty before. */
  stateDir: string;
  /**
   * The drive's state as it stood at the stop, read while the driver still
   * held its locks (`undefined` when it stopped before holding them), so a
   * successor that takes them over cannot change what the report says.
   */
  stoppedState?: { state: DriveState | null };
}

/**
 * Run the drive; whatever ends it once the PR is known (a return, a refusal,
 * a thrown failure) goes through `afterDrive`: the closing report for the
 * dispatcher's wrapper, and `cardAfterDrive`, which moves nothing for a dry
 * run and for the stops no person settles.
 */
export async function main(): Promise<number> {
  const ctx: DriveContext = { pr: "", dryRun: false, stateDir: "" };
  let exit: number;
  try {
    exit = await drive(ctx);
  } catch (error) {
    await afterDrive(ctx, driverExceptionExit(error));
    throw error;
  }
  await afterDrive(ctx, exit);
  return exit;
}

/** The closing report, then the card, for a drive that ended with `exit`. */
async function afterDrive(ctx: DriveContext, exit: number): Promise<void> {
  if (ctx.pr === "") return;
  if (!ctx.dryRun)
    await writeClosingReport(
      ctx.pr,
      exit,
      ctx.stateDir,
      process.env,
      ctx.stoppedState,
    );
  await cardAfterDrive(ctx.pr, exit, ctx.dryRun);
}

async function drive(ctx: DriveContext): Promise<number> {
  const options = parseDriverOptions(process.argv.slice(2));
  ctx.dryRun = options.dryRun;
  let { pr, keepDraft, handoffAt } = options;
  const { maxRounds, dryRun, botsOnly, passTimeout, forward } = options;
  const { takeOver, windowReopened } = options;
  // The pass command as it runs, its model and extra arguments decided
  // (`pass-model.ts`, `pass-args.ts`). Printed re-arm and takeover commands
  // carry `rearm`: the decided pass arguments without a synthesized default
  // model, `--pass-model` when set, and the routing stage, so re-arming
  // preserves whether the original pass command pinned a model and resolves
  // an unpinned one through the same row.
  const pass = decidePass(
    options.agent,
    options.passModel,
    options.passArgs,
    options.routingStage,
  );
  const agent = pass.argv;
  const rearm: RearmPass = {
    agent: pass.args.argv,
    passModel: options.passModel,
    stage: pass.stage,
  };
  // Whether the command as given named a model (the dispatcher's provider
  // pin). The decided command always carries one — `effectivePassAt` adds the
  // configured default to a command that named none — so a CI-repair pass
  // reads this, not the decided command, to tell a pin from that default.
  const commandNamesModel = passCommandNamesModel(options.agent);
  // The wrapper records it on the launch's exit (a dispatched drive): it is
  // the model the pass command line names, which no launch-record field carries.
  driverRuntime.passModel = pass.model;

  const maxRoundsN = resolveMaxRounds(maxRounds);
  const deadlineRetryBudget = resolvePassDeadlineRetries();
  const transportRetryBudget = resolvePassTransportRetries();

  // When a draft is marked Ready: `--keep-draft` wins, else the repository's
  // `pull_requests.mark_ready`. Read once, up front: an unreadable policy
  // stops the drive rather than guessing when to summon more reviewers.
  let markReadyPolicy: MarkReady = 1;
  try {
    markReadyPolicy = prPolicy().markReady;
  } catch (e) {
    fail(1, `drive.ts: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (markReadyPolicy === "never") keepDraft = true;

  applyPassTimeout(passTimeout);

  handoffAt = resolveHandoffAt(handoffAt);

  if (!dryRun && agent.length === 0) {
    fail(
      UNSUPPORTED_CLI_EXIT,
      "usage: drive.ts [PR] [flags] -- <command to run one pass> [args...]",
    );
  }

  const explicitPr = pr;
  pr = await resolvePr(pr);
  if (pr === "") fail(1, "drive.ts: could not resolve a PR number");
  requireCanonicalPr(pr);
  process.env.PR = pr;
  ctx.pr = pr;
  // The authoritative, out-of-band statement of which PR this drive is about.
  // drive-status.ts refuses to run when a pass resolves a different one, which
  // is what makes driver/pass agreement an assertion rather than an inference
  // from whatever the pass's prompt happens to contain. The argv check below
  // stays as a cheap early typo-catcher; this is the guarantee.
  process.env.DRIVE_PR_TARGET = pr;
  // The drive's thread scope, stated the same way (`thread-scope.ts`).
  exportThreadScope(botsOnly);

  // Both shared resources, in a fixed order — see § Single-instance locking.
  // Both are rows of the drive's database: one keyed by PR, one by the working tree
  // — see `worktreeLockName` for why the latter may not be keyed by anything a
  // second driver in the same tree can be configured to compute differently.
  const stateDir = await resolveStateDir();
  ctx.stateDir = stateDir;
  const mailboxDir = await resolveMailboxDir();

  // The durable log. A drive is routinely armed as a background
  // child of a session that ends long before the drive does (do-item's
  // "Arm the drive" step), and its console output dies with that session — so
  // every line this process prints is ALSO appended here, beside the per-PR
  // state it belongs to. The PASS is deliberately not captured: it runs with
  // inherited stdio (see the spawn below), and routing it through a pipe
  // instead would change `run()`'s close semantics — a detached descendant of
  // the pass holding the pipe open past the leader's exit would wedge the
  // round. This log is the DRIVER's narrative: round decisions, refusals,
  // mark-Ready outcomes, and the terminal state.
  const logPath = join(stateDir, `drive-pr-${pr}.log`);
  startDriverLog(logPath);
  console.error(passModelLine(pass));
  console.error(pass.args.line);
  console.error(permissionLine(pass.args.permission));

  // Everything that can refuse from the arguments and the durable state runs
  // before any lock is taken and before a takeover stops anyone: the pass
  // command's target and scope, and a re-arm behind a quota wall. The state
  // check is repeated once the locks are held (`stateUnderLocks`).
  const state = await readDriveState(pr);
  const refusal =
    validatePassCommand(explicitPr, withoutModel(options.agent), botsOnly) ??
    quotaRefusal(state, rearm.agent, windowReopened, rearm);
  if (refusal !== undefined) return refusal;

  // What this driver publishes about itself into its lock claims — the answer
  // to "who is working my worktree, and on what?" that the exit-11 refusal
  // and the `drives.ts` listing surface. Advisory: lock liveness
  // never reads it (`lib/claim.ts`).
  // Deadlined like every other git call in main(): this runs before any
  // lock is acquired and only feeds the advisory worktree display string, so
  // a hung git must not stall the whole drive at startup.
  // The env is scrubbed of GIT_DIR / GIT_WORK_TREE: a hook-launched driver
  // inherits them for another checkout, and they outrank the cwd, so an
  // unscrubbed call would name THAT checkout in `diag.worktree` — which the
  // intent-chain capture spawn below then anchors its `cwd` to.
  const rootRes = await git(["rev-parse", "--show-toplevel"], {
    stderr: "ignore",
    timeoutSec: gitCallTimeoutSeconds(),
    env: gitIdentityEnv(),
  });
  // Resolved once HERE for the FIRST pass, from THIS process's own
  // environment. `startHeartbeat` below re-resolves on its own timer, but
  // only between passes — see `refreshAccountIdentity`'s own comment for
  // why a token-backed identity never needs that (env vars are fixed for
  // this process's life) while a file-backed one does, and why the rewrite
  // is withheld while a pass is actively running (an operator's login swap
  // mid-drive changes which account the NEXT pass bills, and a diag resolved
  // only here would keep reporting the old one for the rest of the drive's
  // life).
  const account = resolveAccountIdentity(agent);
  // This driver's generation: what a mailbox `stop` addresses to end this
  // driver alone (`state/mailbox-stop.ts`). Drawn before the locks, so a
  // refused start spends a number, never reuses one.
  const generation = nextDriverGeneration(driveDb(stateDir), pr);
  const diag: ClaimDiag = {
    pr,
    worktree: rootRes.code === 0 ? rootRes.stdout.trim() : "",
    log: logPath,
    started: currentIso(),
    account,
    model: pass.model,
    permissionMode: pass.args.permission.mode,
    generation,
    mailbox: mailboxDir,
  };
  const treeLock: DriveLock = {
    stateDir,
    name: await worktreeLockName(),
    what: "worktree",
    diag,
  };
  const prLock: DriveLock = {
    stateDir,
    name: prLockName(pr),
    what: `PR #${pr}`,
    diag,
  };
  // A takeover is decided before any lock is taken (`takeover.ts`); its
  // holder is stopped around this tree's lock. Across clones it is decided
  // by the pull request's drive ledger.
  const ledger = await ledgerIdentity(dryRun, stateDir, diag.started);
  const plan = takeOver ? await decideTakeover(pr, ledger) : null;
  const held: DriveLock[] = [];
  using lockResources = new DisposableStack();
  await using lifecycle = installDriverLifecycle(held, undefined, {
    dir: mailboxDir,
    pr,
    generation,
  });
  void lifecycle;
  // Declared after the lock cleanups, so it is disposed before they run.
  await using stopSnapshot = {
    async [Symbol.asyncDispose](): Promise<void> {
      if (ctx.dryRun) return;
      const state = await readDriveState(pr).catch((error: unknown) => {
        swallow(error, "the drive state could not be read for its report");
        return null;
      });
      ctx.stoppedState = { state };
    },
  };
  void stopSnapshot;
  const hold = async (lock: DriveLock): Promise<void> => {
    // A refusal names the holder's doctor verdict, and the takeover command
    // when a takeover would be admitted.
    await explainingRefusal(lock, driveTs, botsOnly, { pr, ...rearm }, () =>
      acquireAfterPendingPass(lock, pr),
    );
    held.push(lock);
    lockResources.use(
      registerCleanup(() => {
        driverRuntime.driverLogRotates = false;
        // An unwitnessed pass termination deliberately abandons these locks.
        if (held.includes(lock)) releaseHeld(lock, prLock, pr, diag.started);
      }),
    );
  };
  await holdTreeAroundTakeover(
    plan,
    pr,
    { tree: treeLock, pr: prLock },
    () => hold(treeLock),
    armCommand(driveTs, pr, botsOnly, "", rearm.agent, rearm),
  );
  // Renewal starts the moment the first lock is held, and runs on its own
  // timer for the rest of the drive — a claim must stay fresh DURING the
  // attach and every pass, not only between them. It renews `held`, so the
  // PR's lock joins it once taken.
  startHeartbeat(held, agent);
  await hold(prLock);
  console.error(
    `drive.ts: PR #${pr} driver generation ${generation}; 'mailbox.ts send ${pr} --kind directive --command stop --generation ${generation}' stops this driver alone.`,
  );

  // The SESSION every drive-state mutation of this drive belongs to, exported
  // once the locks are actually held and before the first such mutation (the
  // attach's own state write and its restart-count clear), so no write of this
  // drive takes a sessionless lease that outlives it (`lease.ts`). This driver plus
  // every round's pass — each a separate agent process, each with an agent pid
  // of its own — must count as ONE session, or round 2's pass would read round
  // 1's lease as a stranger's; and the session has to stay live for the WHOLE
  // drive, so that an interactive session in this same tree is refused between
  // rounds rather than only during one. This process's own pid is the only id
  // that satisfies both: it spans every pass and dies exactly when the drive
  // does. The locks above stop a second DRIVER; this is what extends that
  // guarantee to a driver-by-hand, which takes no lock at all.
  process.env.DRIVE_PR_SESSION = String(process.pid);

  // The acquisition token distinguishes this driver's claim from a reused
  // pid. Both locks and drives.ts compare the same diag.started value.
  process.env.DRIVE_PR_SESSION_STARTED = diag.started;

  // Once both the tree and the PR are ours: the tree is put on the PR's head
  // (its branch, or the head commit detached when another working tree holds
  // the branch), so every round's commit lands on what the attach left, no
  // other driver's tree is ever moved, and no second driver of the PR, in
  // another tree, attaches beside this one. A PR found closed here ends the
  // drive as the round loop's PR_NOT_OPEN does, restart count included, and
  // as a failure (exit 1) when that count could not be cleared. A read the
  // forge's spent rate limit refused waits for a near reset and reads again,
  // or stops FORGE_RATE_LIMITED (`forge-limit-stop.ts`).
  await attachForDrive(
    pr,
    dryRun,
    async () => {
      if (!(await clearPassRetries(pr)))
        fail(
          1,
          `drive.ts: PR #${pr} is not open; its restart count still stands`,
        );
    },
    (limit, mayWait) =>
      attachForgeLimit(
        pr,
        limit,
        mayWait,
        {},
        watchImmediateStop(mailboxDir, pr, generation),
        () => mailboxCheckpointOrExit({ dir: mailboxDir, pr, generation }),
      ),
  );
  // The drive's own `.context/` files must not read as uncommitted changes
  // to any later check (`context-ignore.ts`): the attach made sure of it
  // before it moved the tree, and the branch it left may ignore less.
  await ignoreDriveContext(diag.worktree, dryRun);
  // The base-branch commit the autonomy policy is read from, before
  // anything below reads the level (the re-arm does); every round refreshes it.
  await announcePolicyBase(pr);
  const registry = createDriverRegistry(held);
  await startDriverObservation(
    stateDir,
    pr,
    diag.started,
    registry,
    prLock.nonce as string,
  );
  driverRuntime.driverLogRotates = true;

  // The TREE this drive drives, so a pass measures local HEAD there rather
  // than wherever its shell happens to stand. A pass is an agent with a
  // persistent shell cwd, and the state dir it legitimately reads — the driver
  // log, the durable state — IS the git common dir: one `cd` there and every
  // later `git rev-parse HEAD` answers with the MAIN worktree's head, which in
  // a Conductor checkout is `develop`. Measured: the gate then reported
  // HEAD_LAG against a head that was never going to arrive, the pass did
  // nothing, and the driver counted the round. Empty when the driver could not
  // resolve its own root, in which case the pass keeps the old behaviour.
  if (diag.worktree !== "") process.env.DRIVE_PR_WORKTREE = diag.worktree;

  // Passes inherit the dispatch launch when available. Otherwise the driver
  // identifies itself as the launcher.
  Object.assign(process.env, passLaunchEnv(process.env, pr, generation));
  // The opt-in is decided on the final state (below); none inherited counts.
  exportTargetedChecks(process.env, false);

  // DURABLE knowledge of where this drive's state lives, handed to every pass
  // so the fence never has to re-derive it from a `.git` marker that may be
  // gone by then.
  //
  // `resolveFenceContext` asks git where the state dir is, and falls back to
  // "is a repository in play at all" when git cannot say. That fallback reads
  // the filesystem, so it distinguishes a confirmed absence from an
  // unanswerable look — but a marker that was DELETED or RENAMED is a genuine
  // `ENOENT`, indistinguishable from a tree that never held a repository, and
  // the fence would allow the POST with a still-live lease sitting unread in
  // this directory. No probe can close that from the filesystem alone: the
  // question is not "is there a repository here now" but "was drive state ever
  // resolved here", which only something that remembers can answer.
  //
  // This is that memory, and it costs nothing: the driver already resolved the
  // directory above, the override short-circuits the probe entirely, and every
  // pass is a child of this process. A lease only exists because a drive wrote
  // one, and a drive spawns its own passes — so the path that can actually
  // race an outcome reply is covered.
  //
  // NOT covered, and deliberately not claimed: a purely INTERACTIVE session
  // that took a lease and then lost its `.git`. It has no driver to inherit
  // this from, and recovering the directory after the fact needs durable state
  // outside the repository that nothing here keeps. Named in the fence's own
  // residuals rather than papered over.
  process.env.DRIVE_PR_STATE_DIR = stateDir;

  // The identity of the drive's database at the moment the driver opened it
  // (`db.ts`'s instance id), exported beside the directory: the path is
  // exactly what a database deleted and created again leaves unchanged, and
  // the fence refuses a post when the database it reads is not this one
  // (`lease-context.ts`). A driver that cannot read it fails closed rather
  // than omit it, since a pass would read an omitted one as "no baseline".
  const stateDirIdentity = stateDirIdentityToken(stateDir);
  if (stateDirIdentity === "") {
    fail(
      1,
      `drive.ts: could not establish the identity of the drive's database:`,
      `  ${dbPathFor(stateDir)}`,
      "",
      "Refusing to start. Every pass this drive spawns inherits that identity as",
      "the baseline proving the database was not replaced before the pass began.",
    );
  }
  process.env.DRIVE_PR_STATE_DIR_IDENTITY = stateDirIdentity;

  // The dial reaches the pass the same way $DRIVE_PR_REFLECT_DUE does, and for
  // the same reason: nothing here can read a session's context usage, so this
  // is an INSTRUCTION to the agent, not a guard over it. references/session.md §
  // Handing off before you degrade makes acting on it part of the round; a control
  // loop cannot.
  process.env.DRIVE_PR_HANDOFF_AT = handoffAt;

  await ensureContinuousHandoff(handoffAt, pr);

  // Picking the drive up from its durable state: a quota wall another
  // account may pass, a takeover, parked items a person has answered.
  const current = await stateUnderLocks(pr, rearm.agent, windowReopened, rearm);
  if (typeof current === "number") return current;
  // The pull request's drive ledger next: seed this clone's state from it,
  // refuse to drive beside another clone's driver, claim the drive where
  // this clone does not continue its own ledger.
  const pickup = await armLedger(
    pr,
    ledger,
    plan,
    current,
    armCommand(driveTs, pr, botsOnly, " --take-over", rearm.agent, rearm),
  );
  // Ownership and the seeded state are durable before this driver publishes;
  // every later exit attempts its stopped ledger under the same ownership.
  await using settlement = ledgerSettlement(pr, held, dryRun);
  return await settleOwnedDrive(settlement, async () => {
    // Fixed on the seeded state, before the ledger publishes it and any pass.
    const targeted = await applyTargetedChecks(
      pr,
      options.targetedChecks,
      pickup,
      dryRun,
      held,
    );
    const publication = await publishStartup(pr);
    if (
      targeted.changed &&
      publication !== "no-ledger" &&
      publication !== "landed"
    )
      fail(
        1,
        `drive.ts: PR #${pr}'s targeted-checks choice changed but the initial drive-ledger publication did not land (${publication}); refusing to drive on a choice a fresh clone would not see`,
      );
    const afterStop = await stopPickup(pr, pickup);
    const firstPassNotice = [
      await pickUpDrive(pr, plan, pickup, {
        agent,
        botsOnly,
        dryRun,
        windowReopened,
      }),
      afterStop.notice,
    ]
      .filter((part) => part !== "")
      .join("\n\n");

    // A dry run inspects; it does not work a round. Counting it would inflate
    // the round total the bound is measured against.
    //
    // `--once` too: without it, drive-status.ts takes
    // its OWN internal polling path — up to its full `--timeout` (30 minutes by
    // default) — because `--no-count` marks the reconciliation sweep suppressed
    // (`sweepSuppressed`), and every UNRECONCILED_STOPPERS code (2/7/8/9/10,
    // which includes both repair states this drive can dispatch) can only be
    // CERTIFIED once that sweep has run and succeeded — never true
    // under suppression. So a dry run against a PR sitting in any of those
    // states, or simply not yet settled (case 4), used to block for minutes
    // before reporting anything, which defeats the entire point of a preview.
    // `--once` was already the correct pattern for exactly this shape of call —
    // see `announce-merge-ready.ts`'s own `--no-count` re-read — and this call
    // site is a "re-read" too: dry-run's whole premise is inspecting current
    // state without doing work, i.e. without a prior sweep of its own to lean
    // on either. It still cannot CERTIFY those codes (nothing short of running
    // the sweep can, and a dry run must not mutate GitHub thread state as a side
    // effect of a preview) — it now just says so immediately instead of after a
    // long, silent wait.
    const probeFlags = dryRun ? ["--no-count", "--once"] : [];

    // The budget the rounds enforce: the base plus what a re-arm granted, and
    // under `--rearm-budget` another grant when the counters spent it, held to
    // the round ceiling; a re-arm that finds the ceiling spent stops here.
    return await withRoundBudget(
      pr,
      maxRoundsN,
      { rearm: options.rearmBudget, pastCeiling: options.pastCeiling, dryRun },
      async (budget) => {
        await announceRoundBudget(pr, budget.rounds, handoffAt);
        await capturePickup(pr, dryRun, diag);
        return await runDriverRounds({
          pr,
          mailboxDir,
          generation,
          keepDraft,
          dryRun,
          agent,
          rearmAgent: rearm.agent,
          passModel: options.passModel,
          routingStage: pass.stage,
          passModelOverride: options.passModel !== undefined,
          passCommandNamesModel: commandNamesModel,
          held,
          maxRoundsN: budget.rounds,
          maxAttemptsN: budget.attempts,
          circuit: budget.circuit,
          forward,
          probeFlags,
          markReadyPolicy,
          deadlineRetryBudget,
          transportRetryBudget,
          firstPassNotice,
          settleWorktree: options.settleWorktree,
          escalateConflicts: options.escalateConflicts,
          inheritsEdits: afterStop.inheritsEdits,
        });
      },
    );
  });
}

/**
 * The pass command with its model and extra arguments decided; a refused
 * `--pass-model` or `--pass-args` exits 2, an unreadable setting 1.
 */
function decidePass(
  agent: string[],
  model: string | undefined,
  args: string | undefined,
  stageFlag: string | undefined,
): EffectivePass & {
  args: EffectivePassArgs;
  stage: ReturnType<typeof passStage>;
} {
  try {
    // Keep the stage in the driver: its child passes do not inherit the variable.
    const stage =
      stageFlag === undefined
        ? passStage()
        : passStage({ [ROUTING_STAGE_ENV]: stageFlag });
    if (stageFlag !== undefined && stageFlag !== "all" && stage === undefined)
      return fail(
        UNSUPPORTED_CLI_EXIT,
        "--routing-stage needs a named stage or all",
      );
    delete process.env[ROUTING_STAGE_ENV];
    const extra = effectivePassArgs(agent, args);
    const pass = effectivePassAt(extra.argv, model, stage);
    return { ...pass, args: extra, stage };
  } catch (e) {
    return fail(
      e instanceof PassModelUsageError || e instanceof PassArgsUsageError
        ? 2
        : 1,
      `drive.ts: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** Refuse a pass whose declared target or thread scope differs from the driver. */
function validatePassCommand(
  explicitPr: string,
  agent: string[],
  botsOnly: boolean,
): number | undefined {
  // Guard the mis-targeting above. Only meaningful when the caller NAMED a PR:
  // with no argument the driver and the pass both resolve the current branch's
  // PR, so there is nothing to disagree about. A bare substring test would let
  // PR 12 satisfy a driver waiting on 123, so match the number as a delimited
  // token.
  if (explicitPr !== "" && agent.length > 0) {
    const escaped = explicitPr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const token = new RegExp(`(?:^|[^0-9])${escaped}(?:[^0-9]|$)`);
    const found = agent.some((word) => token.test(word));
    if (!found) {
      console.error(
        `refusing to run: PR #${explicitPr} was given, but the pass command names no PR:`,
      );
      console.error(`  ${agent.map(shellQuote).join(" ")}`);
      console.error(
        "The pass would target the current branch’s PR instead — editing and",
      );
      console.error(
        "resolving threads on a different pull request. Name it explicitly, e.g.",
      );
      console.error(
        `  drive.ts ${explicitPr} -- claude -p "/jig:drive-pr ${explicitPr}"`,
      );
      return UNSUPPORTED_CLI_EXIT;
    }
  }

  // --bots-only scopes what the driver COUNTS. A pass that is not also scoped
  // resolves human threads the count never included, and the loop then
  // converges against a different set than the one it watched.
  if (botsOnly && agent.length > 0) {
    const found = agent.some((word) => word.includes("--bots-only"));
    if (!found) {
      fail(
        UNSUPPORTED_CLI_EXIT,
        "refusing to run: --bots-only was given, but the pass command does not pass it.",
        "The pass would act on human threads the convergence count excludes.",
      );
    }
  }

  return undefined;
}

/**
 * Fixes the round budget, then runs `rounds` under it; a launch the budget
 * stops (a re-arm that finds the round ceiling spent) returns its exit.
 */
async function withRoundBudget(
  pr: string,
  base: number,
  opts: Parameters<typeof roundBudget>[2],
  rounds: (
    budget: Exclude<Awaited<ReturnType<typeof roundBudget>>, number>,
  ) => Promise<number>,
): Promise<number> {
  const budget = await roundBudget(pr, base, opts);
  return typeof budget === "number" ? budget : await rounds(budget);
}

async function announceRoundBudget(
  pr: string,
  maxRoundsN: number,
  handoffAt: string,
): Promise<void> {
  // Separate bounds, each capped at --max-rounds, because they measure
  // different runaways and neither one covers the other:
  //
  //   `counted`   — the DURABLE count of distinct reviewed heads, bumped by
  //                 drive-status.ts. Blind to a pass that never pushes: the
  //                 head does not move, so this never grows.
  //   `attempts`  — the DURABLE count of passes made on the CURRENT head,
  //                 bumped below. Bounds exactly that case.
  //
  // Both are durable, and that is the correction. `attempts` used to be a
  // per-process counter, which bounded a non-pushing pass only within one
  // process: on an unchanged head `counted` stays flat, so every restart of
  // the driver started from zero and granted another full `--max-rounds`, and
  // a harness that restarts drive.ts ran unbounded passes against a "bounded"
  // loop. Keying `attempts` to the head is what keeps a genuine new round from
  // inheriting the previous head's exhausted budget.
  //
  // They stay SEPARATE counters, though. Seeding one from the other — one
  // counter doing both jobs — is what double-counted a head across a resume:
  // the over-limit head is persisted by drive-status.ts before being rejected
  // here, so an operator who raises the limit to that persisted count starts
  // at N, increments to N+1, and rejects the very round they raised the limit
  // to admit.
  //
  // An unreadable stored state is a hard stop, not a zero. Defaulting it would
  // restore exactly the fresh-budget-per-restart hole this closes, on the one
  // path where the evidence has already been lost.
  const resumedRes = await runDriveState(["rounds", pr], {
    stderr: "inherit",
  });
  if (resumedRes.code !== 0) {
    fail(
      1,
      `cannot read the durable drive state for PR #${pr}; refusing to drive on an unknown round budget`,
    );
  }
  const resumedRaw = resumedRes.stdout.trim();
  const resumed = isDigits(resumedRaw) ? Number.parseInt(resumedRaw, 10) : 0;
  if (resumed > 0) {
    console.error(
      `resuming PR #${pr} at round ${resumed} of ${maxRoundsN} (from durable state)`,
    );
  }
  // Announced because it is unenforceable. Every other setting here is checked
  // by something; this one is only ever as real as the pass's own judgement,
  // so the human watching stderr is told what the pass was asked to do.
  if (handoffAt === "never") {
    console.error(
      "handoff: never (continuous) — the pass drives through compaction and leans on",
    );
    console.error(
      `  the durable held batch and .context/pr-drive-${pr}.md to survive it.`,
    );
  } else {
    console.error(
      `handoff: at ~${handoffAt}% context (agent-judged, not measured)`,
    );
  }
}

async function capturePickup(
  pr: string,
  dryRun: boolean,
  diag: ClaimDiag,
): Promise<void> {
  // Keep the PR pin captured from the explicit pickup token before arm.
  // Without an existing pin this helper refuses rather than inferring a source
  // from mutable aliases; rounds report missing scope. Best effort,
  // bounded by helperTimeoutSeconds(), and first-write-wins on every re-arm.
  if (!dryRun) {
    // Anchored to the tree this drive drives (`diag.worktree`), not the
    // ambient cwd: the capture CLI reads its PR lookup, intent-chain root and
    // checked-out branch from process.cwd(), so a driver started from a
    // subdirectory would otherwise verify against a different root.
    const cap = await run(scriptArgv(captureIntentChain, [pr]), {
      stderr: "pipe",
      timeoutSec: helperTimeoutSeconds(),
      ...(diag.worktree === "" ? {} : { cwd: diag.worktree }),
      // `cwd` alone does not bind git to this worktree: an inherited GIT_DIR
      // (a hook-launched driver) outranks it, and the capture CLI's branch
      // check and chain-root lookup both go through git. The child inherits
      // this scrubbed environment for every git call it makes.
      env: gitIdentityEnv(),
    });
    const said = `${cap.stdout.trim()} ${cap.stderr.trim()}`.trim();
    console.error(
      `intent chain: ${cap.code === 0 ? "pinned" : cap.code === 3 ? "not pinned" : `capture failed (exit ${cap.code})`} for PR #${pr}${said === "" ? "" : ` — ${said}`}`,
    );
  }
}

async function ensureContinuousHandoff(
  handoffAt: string,
  pr: string,
): Promise<void> {
  // `never` is the one setting that expects a compaction to happen MID-ROUND,
  // and a compaction between the reply and the resolve drops the held
  // `accepted` batch unless that batch is durable. So it is gated on the
  // durable-hold backend actually being there rather than assumed: a vendored
  // or older drive-state with no `held-keys` command, or state this driver
  // cannot read, would run a continuous drive with exactly the protection
  // missing that makes it safe. The probe is read-only and returns empty on a
  // fresh drive.
  if (handoffAt === "never") {
    const probe = await runDriveState(["held-keys", pr], {
      stderr: "ignore",
    });
    if (probe.code !== 0) {
      fail(
        UNSUPPORTED_CLI_EXIT,
        `refusing --handoff-at never: the durable held batch is unavailable for PR #${pr}.`,
        "That setting runs THROUGH compaction, and a compaction between replying",
        "'**accepted**' and resolving the thread drops the held batch — leaving a",
        "fixed finding re-triaged next round, or two outcome tokens on one thread.",
        `'drive-state.ts held-keys ${pr}' must work first. Either this drive-state.ts`,
        "predates the held batch, or the stored state is unreadable — run it directly",
        "to see which. Until then use --handoff-at 50 (or 75).",
      );
    }
  }
}
