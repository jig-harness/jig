/**
 * The wrapper a dispatched headless pass runs in its terminal:
 *
 *   bun --no-env-file --config=<plugin>/dispatch/bunfig.toml \
 *     <plugin>/dispatch/run.ts <record> <token>
 *
 * It claims its launch record atomically, so a second terminal started for
 * a record already claimed (a launch retried under the same record) exits
 * without starting anything. It then starts
 * `drive.ts <PR> [--take-over] --bots-only --pass-timeout <s> -- <pass>` in
 * the pull request's workspace, the pass being the documented pass command
 * of the account's vendor (`claude -p "/jig:drive-pr --bots-only <PR> <pass role>"`, or
 * Codex's `codex exec …`, with the bypass when the record says the tick
 * admitted it on a host that opted in, and the host's `drive.codex_pass_args`
 * the record keeps before the prompt, or `--pass-args ''` on a record that
 * keeps none, so `drive.ts` adds no others) and the deadline the one the
 * tick admitted it under, with the account's configuration directory set (`CLAUDE_CONFIG_DIR`
 * or `CODEX_HOME`) and the credential variables and the other directory
 * variable removed, so the pass bills the account the tick admitted. When
 * the drive ends it records the exit, and an exit of `QUOTA_PARKED` (`16`,
 * a usage-limit wall) writes the account's wall: the reset the drive
 * recorded, else `wall_backoff` from now. The drive's error output passes
 * through the wrapper, which keeps its end: an exit on `drive.ts`'s usage
 * error (`UNSUPPORTED_CLI`) records the drive's message on the exit
 * (`usage`, one bounded line), which the tick tells a person instead of
 * launching the same command again. The drive's exits are read by name from
 * drive-pr's terminal-state registry (`DRIVE_EXIT`).
 *
 *   bun … run.ts identity claude|codex
 *
 * prints the account identity the drive's own resolver reads in this
 * process's environment; the tick runs it in the wrapper's environment
 * before a launch.
 *
 *   bun … run.ts quota <session-id> <cwd> <since>
 *
 * prints, as JSON, the usage-limit wall the interactive session
 * `<session-id>` met since `<since>`, read with the drive's quota adapters
 * from the configuration directory in this process's environment, or
 * `null` (`lib/quota-probe.ts`); the tick runs it in the session's
 * account's environment.
 *
 *   bun … run.ts tracker <slug> <deadline-ms>
 *
 * prints, as JSON, whether the repository's tracker answers in this
 * process's environment and working directory, opened from the
 * configuration on its input (`lib/tracker-probe.ts`); the tick runs it in
 * an account's environment and the repository's checkout before a stage
 * that touches the tracker (`lib/preflight.ts`).
 *
 * A follow-up's record starts a headless pass instead: its vendor's
 * non-interactive command (`claude -p`, `codex exec`) on the repository's
 * follow-up command and the pull request (`lib/session.ts`), bound to its
 * account the same way. A Claude Code pass gets the host's
 * `drive.pass_args`, read here in the workspace as `drive.ts` reads them for
 * a drive's pass, and a Codex pass the bypass only when the record says the
 * tick admitted it on a host that opted in, with the `drive.codex_pass_args`
 * the record keeps; the wrapper adds no permission of its own. The pass
 * runs with background tasks off (`NO_BACKGROUND_TASKS`), as a drive's
 * passes do: it has no next turn to receive their results. The wrapper stops the pass at the deadline the record names,
 * passes its output through and keeps a bounded diagnostic tail. Its last
 * `Question:` line is also kept unless the pass recorded `done`:
 * that is where a pass that needs a person states its question.
 *
 * A pickup's record starts a headless pass the same way, on
 * `/jig:do-item` with the item's key in the prompt's launch details
 * (`lib/session.ts`), under the pickup's own deadline
 * the record names (`dispatch.pickup_deadline`), its last `Question:` line
 * kept as a follow-up's is. The pass keeps the agent's own model and
 * effort; `do-item` forwards the item's route to the implementer it
 * delegates to. A pickup an earlier release recorded as an interactive
 * session starts its vendor's agent interactively instead, on its route's
 * model and effort.
 *
 * Whatever it starts runs with `JIG_LAUNCH` set to the launch record, so
 * `jig send` refuses that session a person's commands
 * (`shared/launched-session.ts`).
 *
 * A Claude follow-up, steward or pickup pass that exits unsuccessfully
 * within a minute, without a result, a question or its own transcript,
 * could not start: its account is walled, and a follow-up's claim is
 * released for retry. A recognized vendor usage notice identifies a quota
 * wall, which lifts at the reset the notice states (`wall_backoff` from now
 * when that does not read); otherwise its cause stays unknown and the
 * account backs off for `wall_backoff`. An unreadable transcript scan
 * withholds that classification. A failing pass, however long it ran, whose
 * output or transcript ends on the usage notice is a quota wall too.
 * Before it records the exit of a pass that left no closing report, the
 * wrapper records what it saw as the report, `by: wrapper` (a pass that
 * could not start, one it stopped at its deadline, any steward pass), or,
 * for a pickup's or a follow-up's pass it cannot explain, copies the end of
 * its transcript for the steward (`lib/end-report.ts`); a Codex pass's
 * transcript is found by the session id it printed, which the exit keeps.
 * Once the exit is recorded, the wrapper writes the
 * launch's end onto the shared claim this host made for it (a drive's launch
 * claim, a follow-up's marker; `lib/shared-launches.ts`'s `settleAtExit`), so
 * another host reads the end when the launch ends; a write that fails is one
 * line on its output, and the host's next tick with `--apply` writes the end
 * instead. Then, on every exit it recorded (a park and a failure
 * included), the wrapper closes its terminal tab, when the tick recorded it
 * as a run tab (`shared/orca-tabs.ts`): the closing report, or the cause the
 * wrapper, the driver or the steward records, keeps what the tab showed, and
 * a drive's output stays in its driver log. A stage whose exit it could not
 * record keeps the tab until the tick finds the record ended without its
 * wrapper and asks the session runtime to end the run (`endRun`).
 *
 * Once its stage has ended, the wrapper reads and writes its own launch
 * record even when an upgrade during the stage moved the state database past
 * a step that was not additive (`lib/state.ts`'s `enterAfterStage`), so the
 * exit and what follows it are recorded as without the upgrade. A database
 * that refuses it even then (a newer schema without a column it touches)
 * leaves the exit unrecorded: the wrapper says the stage ran and how it
 * ended, and exits with the stage's own code.
 *
 * Exit codes: the stage's own (a drive's exit), also when the state database
 * refuses the wrapper after its stage ran; 2 usage, a token that is not the
 * record's, a state database a newer plugin wrote that refuses the wrapper
 * before its stage starts, so nothing is started, or a follow-up or pickup
 * whose permission settings do not read; 3 the record was already claimed,
 * so nothing started.
 */
import { openCodeUsageCollector } from "../shared/agent-harness/opencode-events.ts";
import { writeOpenCodeDiagnostic } from "./lib/opencode-diagnostic.ts";
import { openCodeVersionProblem } from "../shared/agent-harness/opencode.ts";
import { run } from "../shared/proc.ts";
import { runStage, type Ran, type RunOptions } from "./lib/run-stage.ts";
import { ownPass, startupOf, startupOutputOf } from "./lib/pass-startup.ts";
import { driverCleanupUncertain } from "./lib/stage-cleanup.ts";
import { runProcessEntry } from "./lib/runtime/process-entry.ts";
import { rememberProcessOwner } from "./lib/runtime/process-owner.ts";
import { removeProcessSpool } from "./lib/runtime/process-spool.ts";
import { spawnSupervisor } from "./lib/spawn-supervisor.ts";
import {
  readStageClaim,
  registerStageProcess,
  uncertainStage,
} from "./lib/launch-supervision.ts";
import { resolve } from "node:path";
import { swallow } from "../shared/errors.ts";
import { passOutput } from "./lib/pass-output.ts";
import { captureIdentity, type ProcessIdentity } from "../shared/liveness.ts";
import { endOwnTab } from "../shared/orca-tabs.ts";
import { resolveAccountIdentity } from "../skills/drive-pr/scripts/lib/identity.ts";
import { harnessNamed } from "../shared/agent-harness/index.ts";
import {
  applyLaunchForwarder,
  startLaunchForwarder,
} from "./lib/provider-forwarder.ts";
import type { WrapperRefusal } from "./lib/cancellation.ts";
import { passCommand } from "../skills/drive-pr/scripts/lib/pass-command.ts";
import { DRIVE_EXIT } from "../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { driveTs } from "../skills/drive-pr/scripts/lib/driver/paths.ts";
import * as providerLaunch from "./lib/provider-launch.ts";
import {
  claimRecord,
  isDrive,
  isInteractive,
  type LaunchRecord,
  readEnded,
  readRecord,
  readResult,
  recordExit,
} from "./lib/launches.ts";
import { quotaMain } from "./lib/quota-probe.ts";
import {
  driverReportFile,
  printKeptReport,
  recordAndSay,
} from "./lib/run-report.ts";
import { readDriverReport } from "../shared/driver-report.ts";
import { settleAtExit } from "./lib/shared-launches.ts";
import { labelFollowupRun } from "./lib/followup-label.ts";
import {
  followupPassArgv,
  pickupPassArgv,
  stewardPassArgv,
  sessionArgv,
} from "./lib/session.ts";
import { failureText } from "../shared/failure-text.ts";
import { configuredPassArgs } from "../skills/drive-pr/scripts/lib/pass-args.ts";
import {
  effectivePassAt,
  withHarnessModel,
} from "../skills/drive-pr/scripts/lib/pass-model.ts";
import { buildStageEnv } from "./lib/stage-env.ts";
import {
  enterAfterStage,
  newerStateRefusal,
  stateDbFailure,
} from "./lib/state.ts";
import { writeUnwritten } from "./lib/unwritten-result.ts";
import { stateRoot } from "./receipts.ts";
import { writeWall } from "./lib/walls.ts";
import { tryWriteWall } from "./lib/drive-wall.ts";
import {
  removeProviderSessions,
  settleProviderEnd,
} from "./lib/provider-pass-end.ts";
import { giveBackLaunch } from "./lib/provider-spend.ts";
import { claimSessionRemoval } from "./lib/provider-transcripts.ts";
import { type StartupFailure, startupWall } from "./lib/session-startup.ts";
import { settleUnreported } from "./lib/end-report.ts";
import { runStewardStage, uncertainRuns } from "./lib/steward-stage.ts";
import { currentIso, currentMs } from "../shared/time.ts";

const CLAIMED = 3;

const BUNFIG = resolve(import.meta.dir, "bunfig.toml");

interface StageCommand {
  argv: string[];
  model?: string | null;
}

/**
 * The drive command a record starts, under the same trusted startup as this
 * wrapper: the documented pass command of the record's vendor, under the
 * pass deadline and the host's opt-in the record was admitted with. A Codex
 * pass carries the extra words the record keeps; with none, `--pass-args ''`
 * keeps `drive.ts` from adding any it reads later.
 */
function driveCommand(record: LaunchRecord, script: string): StageCommand {
  const pr = String(record.pr);
  const deadline = record.passTimeoutSec;
  const settleTree =
    record.redrive?.uncleanTree === true ||
    (record.rearmLabel != null && record.facts.includes(", exit 12,"));
  const words = admissionWords(record);
  const rawPass = passCommand(
    record.vendor,
    pr,
    record.codexBypass === true,
    words,
  );
  const defaultModel = record.provider?.model;
  const command =
    defaultModel === undefined
      ? rawPass
      : withHarnessModel(rawPass, defaultModel);
  const resolved =
    harnessNamed(record.vendor)?.parseProviderModel !== undefined
      ? effectivePassAt(command, undefined, "rearm", record.provider?.provider)
      : { argv: command };
  const pass = resolved.argv;
  const resolvedModel = "model" in resolved ? resolved.model : undefined;
  const pinned = !readsLaunchArgs(record) && words.length === 0;
  if (settleTree)
    pass[pass.length - 1] +=
      "\nThe original tree holds uncommitted work. Inspect it: commit and push edits that belong to this change, or discard edits only when they are known disposable. Stop if ownership is unclear. Settle the existing tree before reporting convergence.";
  return {
    ...resolved,
    ...(resolvedModel === undefined && defaultModel !== undefined
      ? { model: defaultModel }
      : {}),
    argv: [
      process.execPath,
      "--no-env-file",
      `--config=${BUNFIG}`,
      script,
      pr,
      ...(record.action === "takeover" ? ["--take-over"] : []),
      // A re-arm a person asked for (their request label): a drive stopped on
      // its round budget is granted one more instead of stopping on its first
      // check. The steward's and the tick's re-drives never renew it.
      ...(record.rearmLabel != null ? ["--rearm-budget"] : []),
      "--bots-only",
      ...(settleTree ? ["--settle-worktree"] : []),
      ...(record.escalateConflicts === true ? ["--escalate-conflicts"] : []),
      ...(pinned ? ["--pass-args", ""] : []),
      ...(typeof deadline === "number"
        ? ["--pass-timeout", String(deadline)]
        : []),
      "--",
      ...pass,
    ],
  };
}

/** The host's extra pass words the record kept at admission: only a harness that keeps them there carries them, and one that takes none is pinned to none. */
function admissionWords(record: LaunchRecord): readonly string[] {
  return harnessNamed(record.vendor)?.capabilities.hostArgsAt === "admission"
    ? (record.codexPassArgs ?? [])
    : [];
}

/** Whether the record's harness reads the host's extra pass words as the pass starts; one that fixed them at admission pins them. */
function readsLaunchArgs(record: LaunchRecord): boolean {
  const at = harnessNamed(record.vendor)?.capabilities.hostArgsAt;
  return at === undefined || at === "launch";
}

/** The drive script: `drive-pr`'s, unless a test names another. */
function driveScript(): string {
  return process.env.JIG_DISPATCH_DRIVE_SCRIPT || driveTs;
}

/** How much of a drive's usage message its exit keeps. */
const USAGE_CHARS = 600;
/**
 * What a record starts: a drive's pass, a follow-up's or a pickup's pass
 * with the host's `drive.pass_args` (read in the workspace, which is the
 * working directory by now), or an interactive pickup an earlier release
 * recorded. Throws when the pass's permission settings do not read.
 */
export function stageCommand(
  record: LaunchRecord,
  stewardRuntime?: string,
): StageCommand {
  if (isDrive(record)) return driveCommand(record, driveScript());
  if (isInteractive(record)) return { argv: sessionArgv(record) };
  // Only a harness that reads the host's pass args at launch needs this read.
  const words = readsLaunchArgs(record) ? configuredPassArgs().words : [];
  const stage =
    record.action === "steward" || record.action === "followup"
      ? record.action
      : "pickup";
  const argv =
    stage === "steward"
      ? stewardPassArgv(record, words, stewardRuntime)
      : stage === "followup"
        ? followupPassArgv(record, words)
        : pickupPassArgv(record, words);
  // Measure the selected model only when a provider context window makes the
  // admission-time model part of this launch's contract. Otherwise preserve
  // the harness command so ordinary subscription passes choose their own
  // default model.
  const provider = record.provider?.provider;
  return record.provider?.contextWindow === undefined &&
    harnessNamed(record.vendor)?.parseProviderModel === undefined
    ? { argv }
    : effectivePassAt(argv, undefined, stage, provider);
}

/** How the wrapper runs a record's stage: its own pass under its deadline, its last question kept; a drive with the end of its error output kept; anything else as it is. */
function runOptions(record: LaunchRecord): RunOptions {
  if (!ownPass(record))
    return {
      keepOutput: isDrive(record),
      keepErrors: isDrive(record),
      deadlineSec: 0,
    };
  const deadline = record.passTimeoutSec;
  return {
    keepOutput: true,
    deadlineSec: typeof deadline === "number" ? deadline : 0,
  };
}

/** Keep bounded diagnostic output independently of whether a pass asked a question. */
function saidOf(
  record: LaunchRecord,
  ran: Ran,
): { said?: string; context?: string } {
  return passOutput(ran, readResult(record.id), record.token);
}

/**
 * The drive's message on an exit on its usage error: from the last line its
 * output starts with `drive.ts` (where `drive.ts` states a refusal), else its
 * last lines, joined into one line and bounded.
 */
function usageOf(
  record: Pick<LaunchRecord, "action">,
  ran: Pick<Ran, "code" | "errors">,
): { usage?: string } {
  if (!isDrive(record) || ran.code !== DRIVE_EXIT.UNSUPPORTED_CLI) return {};
  const lines = (ran.errors ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "");
  let from = lines.length - 3;
  for (const [i, line] of lines.entries())
    if (line.startsWith("drive.ts")) from = i;
  const said = lines.slice(Math.max(0, from)).join(" ");
  if (said === "") return {};
  return {
    usage:
      said.length > USAGE_CHARS ? `${said.slice(0, USAGE_CHARS - 1)}…` : said,
  };
}

/** Record the stopped drive's account wall before releasing its slot. */
async function recordDriveWall(
  record: LaunchRecord,
  code: number | null,
): ReturnType<typeof tryWriteWall> {
  if (
    !isDrive(record) ||
    record.pr === null ||
    code !== DRIVE_EXIT.QUOTA_PARKED
  )
    return { refused: false, parked: true };
  return tryWriteWall({ ...record, pr: record.pr });
}

/** The terminal a refusing wrapper was opened in has nothing to show a person: close it. */
async function closeRefusedTab(): Promise<void> {
  try {
    const line = await endOwnTab(true);
    if (line !== null) console.error(`jig dispatch run: ${line}`);
  } catch (error) {
    swallow(error, "the refusing wrapper's tab could not be closed");
  }
}

/** A wrapper or supervisor must publish ownership before starting its stage. */
async function publishOwner(record: LaunchRecord, identity: ProcessIdentity) {
  const written = await rememberProcessOwner(record, identity);
  if (written.ok) return true;
  console.error(`jig dispatch run: ${written.failure.reason}`);
  recordExit(record.id, {
    at: currentIso(),
    code: 3,
    signal: null,
    beforeStage: true,
  });
  giveBackLaunch(record);
  await endSharedClaim(record.id);
  return false;
}

async function finishWrapper(record: LaunchRecord): Promise<void> {
  if (record.runtime === "process") {
    try {
      const ended = readEnded(record.id);
      if (
        ended?.report != null &&
        ended.state.kind === "ended" &&
        ended.state.exit.code === 0 &&
        ended.state.exit.signal === null &&
        (ended.result === null || ended.result === "done")
      )
        removeProcessSpool(record.id);
    } catch (error) {
      swallow(error, "the run's output spool stays for inspection");
    }
  } else await closeTabOnExit(record.id);
}

async function wrap(id: string, token: string): Promise<number> {
  const record = readRecord(id);
  if (record === null || record.token !== token) {
    console.error(
      `jig dispatch run: ${id} is not a launch record with that token`,
    );
    return 2;
  }
  if (record.workspace === null) {
    console.error(`jig dispatch run: ${id} names no workspace`);
    return 2;
  }
  const identity = await captureIdentity(
    process.pid,
    record.runtime === "process",
  );
  if (!identity.ok) {
    console.error(`jig dispatch run: ${identity.failure.reason}; not starting`);
    return 2;
  }
  const claim = {
    ...identity.value,
    claimedAt: currentIso(),
    ...(!isInteractive(record)
      ? { supervision: { supervisor: null, child: null } }
      : {}),
  };
  if (!claimRecord(id, claim)) {
    console.error(
      `jig dispatch run: ${id} is already claimed; nothing started`,
    );
    if (record.runtime !== "process") await closeRefusedTab();
    return CLAIMED;
  }
  if (!(await publishOwner(record, identity.value))) return 3;
  // A provider account's credential is resolved here, before anything starts.
  if (
    !(await providerLaunch.launchCredential(record, () => endSharedClaim(id)))
  )
    return 2;
  process.chdir(record.workspace.path);
  let code: number;
  if (isInteractive(record)) {
    code = await executeStage(id, record);
  } else {
    code = await spawnSupervisor(
      id,
      token,
      record.runtime === "process",
      providerLaunch.supervisorEnvironment(record),
    );
    enterAfterStage();
  }
  await finishWrapper(record);
  providerLaunch.endLaunch();
  return code;
}

/**
 * Whether the supervisor recorded the stage's exit. A state database that
 * refuses this wrapper reads as no exit: the supervisor has already said why,
 * and the tab stays for a person.
 */
function supervisedEnded(id: string): boolean {
  try {
    return readEnded(id)?.state.kind === "ended";
  } catch (error) {
    if (newerStateRefusal(error) === null) throw error;
    return false;
  }
}

async function executeStage(
  id: string,
  record: LaunchRecord,
  owner?: RunOptions["owner"],
): Promise<number> {
  const run = (runtime?: string) => runStageIn(id, record, owner, runtime);
  return record.action === "steward"
    ? runStewardStage(id, record, endSharedClaim, run)
    : run();
}

/** Abort a launch before its stage starts, returning its slot and spend reservation. */
async function abortBeforeStage(
  id: string,
  record: LaunchRecord,
  reason: string,
  refusal?: WrapperRefusal,
): Promise<number> {
  console.error(`jig dispatch run: ${reason}; not starting`);
  recordExit(id, {
    at: currentIso(),
    code: 2,
    signal: null,
    ...(refusal === undefined
      ? {}
      : { beforeStage: true as const, wrapperRefused: refusal }),
  });
  giveBackLaunch(record);
  await endSharedClaim(id);
  return 2;
}

/** Run the stage inside a per-launch redirect forwarder when its provider route is guarded. */
async function runWithForwarder(
  id: string,
  record: LaunchRecord,
  workspacePath: string,
  command: StageCommand,
  owner?: RunOptions["owner"],
): Promise<number> {
  const guard = startLaunchForwarder(record);
  if (!guard.ok) {
    if (guard.failure.cause !== undefined)
      swallow(guard.failure.cause, guard.failure.reason);
    return abortBeforeStage(id, record, guard.failure.reason, "redirect-guard");
  }
  const forwarder = guard.value;
  const extraSecrets = forwarder === null ? [] : [forwarder.token];
  const collector =
    record.vendor === "opencode" ? openCodeUsageCollector() : undefined;
  let ran: Ran;
  try {
    const endpoint = forwarder?.mode === "env" ? forwarder.url : undefined;
    const { argv, env } = applyLaunchForwarder(
      command.argv,
      buildStageEnv(id, record, endpoint),
      forwarder,
      isDrive(record),
    );
    ran = await runStage(argv, workspacePath, env, {
      ...runOptions(record),
      ...(collector === undefined ? {} : { usageCollector: collector }),
      ...(owner === undefined ? {} : { owner }),
      secrets: [...providerLaunch.stageSecrets(record), ...extraSecrets],
    });
  } finally {
    await forwarder?.stop();
  }
  return finishCollectedStage(
    record,
    ran,
    command.model,
    collector,
    extraSecrets,
  );
}

async function runStageIn(
  id: string,
  record: LaunchRecord,
  owner?: RunOptions["owner"],
  stewardRuntime?: string,
): Promise<number> {
  if (record.workspace === null) return 2;
  if (record.vendor === "opencode") {
    const version = await run(["opencode", "--version"], {
      cwd: record.workspace.path,
      env: providerLaunch.stageEnvironment(process.env, record),
      timeoutSec: 10,
    });
    const problem =
      version.code === 0 && !version.timedOut
        ? openCodeVersionProblem(version.stdout)
        : "could not verify the required OpenCode version";
    if (problem !== null) return abortBeforeStage(id, record, problem);
  }
  let command: StageCommand;
  try {
    command = stageCommand(record, stewardRuntime);
  } catch (error) {
    return abortBeforeStage(id, record, failureText(error));
  }
  if (
    record.provider?.contextWindow !== undefined &&
    command.model !== record.provider.model
  )
    return abortBeforeStage(
      id,
      record,
      `the selected model ${command.model ?? "(the harness default)"} does not match the provider account model ${record.provider.model ?? "(none)"} that declares context_window`,
    );
  return runWithForwarder(id, record, record.workspace.path, command, owner);
}

/** Keep the diagnostic while this process still holds the launch credential. */
function finishCollectedStage(
  record: LaunchRecord,
  ran: Ran,
  model: StageCommand["model"],
  collector: ReturnType<typeof openCodeUsageCollector> | undefined,
  extraSecrets: readonly string[] = [],
): Promise<number> {
  if (model !== undefined) ran.model = model;
  if (collector !== undefined)
    writeOpenCodeDiagnostic(record, ran, collector.diagnostic());
  return finishRun(
    record.id,
    record,
    providerLaunch.redactedRan(ran, record, extraSecrets),
  );
}

/** A separate process owns the stage and its exit, surviving wrapper death to stop it. */
async function supervise(id: string, token: string): Promise<number> {
  providerLaunch.takeHandedCredential(id);
  const record = readRecord(id);
  const wrapper = readStageClaim(id, token);
  if (
    record === null ||
    record.token !== token ||
    record.workspace === null ||
    !wrapper?.supervision
  )
    return 2;
  const identity = await captureIdentity(
    process.pid,
    record.runtime === "process",
  );
  if (!identity.ok) {
    console.error(identity.failure.reason);
    return 2;
  }
  const registered = registerStageProcess(
    id,
    token,
    "supervisor",
    identity.value,
    wrapper,
  );
  if (!registered.ok) {
    swallow(registered.failure.cause, registered.failure.reason);
    console.error(registered.failure.reason);
    return 3;
  }
  if (!(await publishOwner(record, identity.value))) return 3;
  process.chdir(record.workspace.path);
  return executeStage(id, record, {
    id,
    token,
    wrapper,
    supervisor: identity.value,
    ...(record.runtime === "process"
      ? { remember: (child) => rememberProcessOwner(record, child) }
      : {}),
  });
}

/** The session id a pass printed at its start (Codex's); Claude Code's is the one the tick minted (`sessionId`). */
function sessionOf(record: LaunchRecord, ran: Ran): string | null {
  const harness = harnessNamed(record.vendor);
  return harness?.capabilities.sessionId === "printed" && ownPass(record)
    ? harness.sessionIdIn(ran.head)
    : null;
}

/**
 * Wall an account before releasing the slot held by a pass that stopped on
 * its account (`startupWall`). The notice is read before the write, so only
 * the write's failure is the wall's to absorb.
 */
function recordStartupWall(
  record: LaunchRecord,
  startup: string,
  output: string,
): boolean {
  const wall = startupWall(record, startup, output, currentMs());
  try {
    writeWall(wall);
    return true;
  } catch (error) {
    swallow(
      error,
      "the unstarted session's account backoff could not be recorded",
    );
    return false;
  }
}

/** Keep the wrapper's explanation or transcript before publishing the exit. */
function settlePassReport(
  record: LaunchRecord,
  ran: Ran,
  startup: StartupFailure | undefined,
  session: string | null,
): void {
  settleUnreported(
    record,
    {
      code: ran.code,
      signal: ran.signal,
      ...(startup === undefined ? {} : { startup }),
      timedOut: ran.timedOut === true,
      ...(startup === "sign-in" || ran.output === undefined
        ? {}
        : { output: ran.output }),
    },
    record.sessionId ?? session,
  );
}

/** Publish the report and exit together, preserving evidence if the state store fails. */
function recordFinishedExit(
  id: string,
  record: LaunchRecord,
  ran: Ran,
  wallUnrecorded: boolean,
  providerRefused = false,
): void {
  const { code, signal } = ran;
  try {
    // Every read of the state database sits inside the boundary that keeps the exit evidence, so a database that refuses reads still leaves it.
    const { startup, phrase } = startupOf(record, ran);
    // A provider's refusal already walled the account for its own class and reset: the startup wall would replace it with `wall_backoff`.
    const startupWallUnrecorded =
      startup !== undefined &&
      !providerRefused &&
      !recordStartupWall(record, startup, startupOutputOf(ran));
    // The report before the exit: a tick that reads the exit reads its report too.
    recordAndSay(id, record.action, startup, startupWallUnrecorded);
    const session = sessionOf(record, ran);
    settlePassReport(record, ran, startup, session);
    recordExit(id, {
      at: currentIso(),
      code,
      signal,
      ...(wallUnrecorded || startupWallUnrecorded
        ? { wallUnrecorded: true as const }
        : {}),
      ...(startup === undefined ? {} : { startup }),
      ...(phrase === undefined ? {} : { signInPhrase: phrase }),
      ...(session === null ? {} : { session }),
      ...(startup === "sign-in" ? {} : saidOf(record, ran)),
      ...(ran.model === undefined ? {} : { model: ran.model }),
      ...usageOf(record, ran),
    });
  } catch (error) {
    const why = stateDbFailure(error);
    if (!isDrive(record) && why !== null)
      writeUnwritten(stateRoot(), id, record.token, "exit", why);
    throw error;
  }
}

/**
 * Publish a finished stage's exit and what follows it. A state database that
 * refuses this wrapper even past its stage (`enterAfterStage`) is said here,
 * as a stage that ran: the wrapper's exit stays the stage's.
 */
async function finishRun(
  id: string,
  record: LaunchRecord,
  ran: Ran,
): Promise<number> {
  enterAfterStage();
  try {
    return await publishEnd(id, record, ran);
  } catch (error) {
    const newer = newerStateRefusal(error);
    if (newer === null) throw error;
    console.error(
      `jig dispatch run: the stage ran and ended (${endOf(ran)}), and its exit is not recorded: ${newer}`,
    );
    return ran.code ?? 1;
  }
}

/** How a stage ended, as one phrase. */
function endOf(ran: Pick<Ran, "code" | "signal">): string {
  if (ran.code !== null) return `exit ${ran.code}`;
  return ran.signal === null ? "without a code" : `signal ${ran.signal}`;
}

/** Publish a finished stage's exit, unless its processes may still run. */
async function publishEnd(
  id: string,
  record: LaunchRecord,
  ran: Ran,
): Promise<number> {
  const { code } = ran;
  if (ran.unconfirmed || (await driverCleanupUncertain(record, ran))) {
    uncertainRuns.add(id);
    uncertainStage(id);
    // Unconfirmed cleanup keeps the account slot until reconciliation or clearance.
    console.error(
      "jig dispatch run: the pass's process tree could not be shown to have ended; no exit is recorded",
    );
    // The driver's report is kept all the same: it never touches the exit.
    if (isDrive(record)) {
      recordAndSay(id, record.action, undefined);
      printKeptReport(id);
    }
    return code ?? 1;
  }
  // The wall first: once the exit is published the record no longer holds its
  // slot, and a tick in between would admit the walled account.
  const wall = await recordDriveWall(record, code);
  // Read for every drive: the closing report and the model the driver decided
  // its passes run on both come from this file, which `recordAndSay` removes
  // below. Any other stage's model is the wrapper's own (`stageCommand`).
  const report = isDrive(record)
    ? readDriverReport(driverReportFile(id), id)
    : null;
  if (
    ran.model === undefined &&
    report?.ok === true &&
    report.value?.passModel !== undefined
  )
    ran.model = report.value.passModel;
  // Marked before the exit frees the account's slot, so no tick's idle sweep
  // can reach the database between the exit and the removal.
  const releaseRemoval = claimSessionRemoval(record);
  const refusal = settleProviderEnd(record, ran, {
    driveRefusalRecorded: wall.refused && wall.parked,
    drivePassesCompleted:
      report?.ok === true && report.value?.drivePassesCompleted === true,
  });
  recordFinishedExit(
    id,
    record,
    ran,
    !refusal.parked || (!wall.parked && !refusal.refused),
    wall.refused || refusal.refused,
  );
  removeProviderSessions(record, ran, undefined, releaseRemoval);
  await endSharedClaim(id);
  await labelFollowupRun(id);
  printKeptReport(id);
  return code ?? 1;
}

/**
 * Write the launch's end onto its shared claim, now that its exit is
 * recorded. What could not be written is one line here each, and the next
 * tick writes it; the wrapper's exit stays the stage's.
 */
async function endSharedClaim(id: string): Promise<void> {
  let failures: string[];
  try {
    const ended = readEnded(id);
    failures = ended === null ? [] : await settleAtExit(ended);
  } catch (error) {
    failures = [failureText(error)];
  }
  for (const why of failures)
    console.error(
      `jig dispatch run: the launch's end is not on its claim (${why}); the next tick writes it`,
    );
}

/**
 * Close the run's tab once its exit is recorded, whatever the exit: the
 * closing report, or the cause the wrapper, the driver or the steward
 * records, holds what a person read the tab for. A stage whose exit is not
 * recorded (its processes may still run), or that ended on a wall that could
 * not be recorded (a person clears it), keeps the tab, which the tick's
 * `endRun` closes once the record reads as ended. A failure only says so.
 */
async function closeTabOnExit(id: string): Promise<void> {
  let ended: boolean;
  try {
    ended = supervisedEnded(id);
  } catch (error) {
    console.error(
      `jig dispatch run: the run's tab stays open: its exit did not read (${failureText(error)})`,
    );
    return;
  }
  if (!ended) return;
  try {
    const line = await endOwnTab(true);
    if (line !== null) console.error(`jig dispatch run: ${line}`);
  } catch (error) {
    swallow(error, "the run's tab could not be closed");
  }
}

/** `run.ts tracker <slug> <deadline-ms>`: the tracker preflight's answer, the configuration read from the input. */
async function trackerMain(slug: string, deadline: string): Promise<number> {
  const deadlineMs = Number(deadline);
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1) {
    console.error(
      `jig dispatch run: ${deadline} is not a deadline in milliseconds`,
    );
    return 2;
  }
  // Loaded only here: the wrapper itself never opens a tracker.
  const { answerText, reachTracker } = await import("./lib/tracker-probe.ts");
  let values: unknown;
  try {
    values = JSON.parse(await Bun.stdin.text());
  } catch (error) {
    // The tick's own handing over failed: that says nothing of the account's credential.
    console.log(
      JSON.stringify({
        ok: false,
        kind: "config",
        reason: `the configuration on the input did not read: ${answerText(error)}`,
      }),
    );
    return 0;
  }
  console.log(
    JSON.stringify(await reachTracker(values, slug, process.cwd(), deadlineMs)),
  );
  return 0;
}

/** `run.ts identity <harness>`: the account the named harness reads in this environment. */
function identityMain(name: string): number {
  // A provider account's declared identity comes before the harness's own reading.
  const program = harnessNamed(name)?.program ?? name;
  console.log(JSON.stringify(resolveAccountIdentity([program])));
  return 0;
}

/** The wrapper's command line; `jig dispatch run` reaches it too. */
export async function runMain(argv: string[]): Promise<number> {
  if (argv[0] === "identity" && argv.length === 2)
    return identityMain(argv[1] as string);
  if (argv[0] === "quota" && (argv.length === 4 || argv.length === 5))
    return quotaMain(argv.slice(1));
  if (argv[0] === "tracker" && argv.length === 3)
    return trackerMain(argv[1] as string, argv[2] as string);
  const supervising = argv[0] === "supervise" && argv.length === 3;
  if (!supervising && argv.length !== 2) {
    console.error(
      "usage: run.ts <record> <token> | run.ts identity <harness> | run.ts quota <session-id> <cwd> <since> | run.ts tracker <slug> <deadline-ms>",
    );
    return 2;
  }
  try {
    return supervising
      ? await supervise(argv[1] as string, argv[2] as string)
      : await wrap(argv[0] as string, argv[1] as string);
  } catch (error) {
    // A state database a newer plugin wrote, refusing the wrapper before its
    // stage starts: nothing is started. Past the stage, `finishRun` says it.
    const newer = newerStateRefusal(error);
    if (newer === null) throw error;
    console.error(`jig dispatch run: ${newer}`);
    return 2;
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  process.exitCode =
    args[0] === "process-entry" && args.length === 4
      ? await runProcessEntry(
          args[1] as string,
          args[2] as string,
          args[3] as string,
        )
      : await runMain(args);
}
