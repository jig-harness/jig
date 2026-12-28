#!/usr/bin/env bun
/**
 * Run a step that can outlive the Bash tool's per-call ceiling from inside a
 * headless driver pass, and block on it within the turn.
 *
 * WHY. A driver pass is a one-shot `claude -p`: the commit and `finish-round.ts`
 * must finish before the turn ends, yet either can exceed one Bash call
 * (`drive-pr-selftest` on commit, the pre-push suite on push). So the step is
 * launched once and waited on as often as the ceiling requires.
 *
 * On POSIX the command stays in the pass's process group, so PASS_DEADLINE
 * and stop signalling reach it. On Windows the launch records the runner's
 * creation identity in the pass's process registry before returning, so the
 * pass can stop its recorded tree after the launcher exits. A descendant
 * which escapes observation remains the residual described below.
 *
 * Raw `spawn` rather than `shared/drive/proc.ts`'s `run()`, on purpose: `run()` blocks
 * until its child exits, and this helper's whole job is to outlive the `launch`
 * call. It is bounded twice instead: by belonging to the pass's cancellation
 * tree (above), which `drive.ts` ends on PASS_DEADLINE/stop, and by the runner's own
 * deadline (`$DRIVE_PR_FOREGROUND_WAIT_TIMEOUT`, default 5400s — the pass's own
 * `$DRIVE_PR_PASS_TIMEOUT` default, so a command cannot outlive the pass that
 * launched it; deliberately NOT the push-only `$DRIVE_PR_PUSH_TIMEOUT`, since
 * the command is often `finish-round.ts`, whose push is one stage among several),
 * which terminates the command's process tree, so a pass that exits after `launch` without ever waiting cannot leave
 * a commit or push running past that point. A timed-out command reports
 * `command-exit: 124`.
 *
 * Usage:
 *   foreground-wait.ts launch -- <command> [args...]   returns once started
 *   foreground-wait.ts wait [--max-sec N]              default 540
 *
 * `launch` returns once the runner has started the command, so a later
 * cancellation of the runner's tree reaches it (lib/foreground-start.ts).
 *
 * NOT UNDER CODEX. Codex's default Linux sandbox runs a tool call in a PID
 * namespace of its own and ends the call's processes, even a `setsid` one,
 * when it returns. The sandbox can be bypassed or share the caller's
 * namespace, and a runner's survival cannot be verified from inside it, so as
 * a conservative policy `launch` refuses (exit 4) before it writes anything,
 * naming Codex's own long-running command session as the way to run the step.
 *
 * STATE. Every launch owns one generation directory,
 * `.context/foreground-wait/gen-<n>/` (ignored, `context-ignore.ts`; tagged disposable with a
 * `CACHEDIR.TAG` beside the generations), holding that launch's log,
 * pids and result. The directory is the launch claim: `mkdir` is atomic, so of
 * two concurrent launches exactly one creates `gen-<n+1>`, and no launch can
 * touch another's files. The result is published by rename
 * (`result.json.tmp` → `result.json`), so a reader sees all of it or none.
 *
 * EXIT CODES are the helper's own and never a command's: a command's exit
 * status is never returned as this process's, because it would collide with the
 * control codes below. `wait` exits 0 finished with the command exiting 0;
 * 30 finished with command failure or an unwitnessed process tree (the `command-exit:` line carries its
 * status and signal); 20 still running — call `wait` again, never `launch`;
 * 21 nothing of the launch is alive and no result was published; 2 usage / no
 * launch on record. `launch` exits 3 while an earlier launch is running or its tree is unresolved, so a
 * second copy of a push can never start beside the first, and 4 under Codex
 * (above). A `wait` that exits 21 says the runner was lost and shows at least
 * the log's last 4 KiB, repeating what an earlier `wait` already relayed.
 *
 * LIVENESS is the live (non-zombie) process tree under the launch's recorded
 * pids, read from the native process table, never bare pid existence: an unreaped zombie answers
 * `kill(pid, 0)` forever. RESIDUAL, stated rather than closed: a descendant
 * that outlives BOTH the runner and the command (re-parented to init) is
 * invisible here, as is a command started in the instant between `spawn` and
 * the runner publishing `cmd.pid` if the runner is killed in that instant, and
 * a command the runner starts after a cancellation that began while `launch`
 * was still waiting for it has captured the runner's tree.
 * Exit 21 therefore says "no recorded process is alive", not "everything the
 * command started has stopped" — the caller's own post-check (`git log`,
 * `finish-round.ts` idempotence) stays the authority before relaunching.
 */
import { driveScript, scriptArgv } from "./lib/scripts.ts";
import {
  trackForegroundAnchor,
  type ForegroundTreeState,
} from "./lib/foreground-process-tree.ts";
import {
  claimGenerationLauncher,
  ownsGenerationLauncher,
} from "./lib/foreground-claim.ts";
import {
  handOffToRunner,
  LAUNCH_CANCELLED_NOTE,
} from "./lib/foreground-start.ts";
import {
  armCommandDeadline,
  forceOwnedChild,
  registerRunnerSnapshot,
} from "./lib/foreground-runner-support.ts";
import { liveOrUnknownTargets } from "../../../../../plugin/shared/process-uncertainty.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runMain, testPacing } from "../../../../../plugin/shared/drive/cli.ts";
import {
  refuseUnderCodex,
  relayLog,
  reportLost,
} from "./lib/foreground-log.ts";
import { readTimeoutEnv } from "../../../../../plugin/shared/drive/proc.ts";
import {
  preciseLinuxIdentity,
  preciseLinuxSubtree,
  processTable,
} from "../../../../../plugin/shared/process-table.ts";
import { markDisposable } from "../../../../../plugin/shared/disposable-mark.ts";
import {
  beginProcessRegistration,
  clearPendingProcessRegistration,
  processCompletionPath,
  publishProcessCompletion,
} from "../../../../../plugin/shared/process-registry.ts";
import {
  captureProcessTree,
  forceIdentityTargetsAndWitness,
  signalIdentityTargets,
} from "../../../../../plugin/shared/process-tree.ts";
import {
  liveTargets,
  type PsRow,
  type Target,
  witnessStep,
} from "./lib/process-witness.ts";
import { swallow } from "../../../../../plugin/shared/errors.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";
import {
  blocksAdmission,
  killZero,
  readPid,
  readResult,
  running,
  type Result,
  type SettledRecords,
} from "./lib/foreground-state.ts";

const ROOT = join(process.cwd(), ".context", "foreground-wait");
// ps formats lstart in the caller's timezone. Keep every identity in this
// generation comparable even when a later wait has a different environment.
const PROCESS_TIME_ZONE =
  process.platform === "win32"
    ? undefined
    : (process.env.TZ ?? Temporal.Now.timeZoneId());
/**
 * Grace before force termination: POSIX first sends SIGTERM; Windows has no
 * generic cooperative CLI signal and gives the command time to exit. This,
 * `TRACK_POLL_MS` and `WAIT_POLL_MS` take a test pacing seam (`testPacing`).
 */
const KILL_GRACE_MS = testPacing(
  "DRIVE_PR_FOREGROUND_WAIT_KILL_GRACE_MS",
  10_000,
  10,
);
/** One budget covers capture, grace, force and the final witness. */
const CANCEL_BUDGET_MS = testPacing(
  "DRIVE_PR_FOREGROUND_WAIT_CANCEL_MS",
  30_000,
  100,
);
/** The runner binds itself within the cancel budget plus one bounded read. */
const START_BUDGET_MS = CANCEL_BUDGET_MS + 10_000;
const DEFAULT_DEADLINE_SEC = 5400;
const DEADLINE_ENV = "DRIVE_PR_FOREGROUND_WAIT_TIMEOUT";
/** Most bytes the runner retains in the log; the rest is dropped and said so. */
const LOG_RETAIN_BYTES = 16 * 1024 * 1024;
/** Written by a launch that gave up waiting; the runner starts nothing after it. */
const CANCEL_FILE = "cancel";

function generations(): number[] {
  if (!existsSync(ROOT)) return [];
  return readdirSync(ROOT)
    .map((n) => /^gen-(\d+)$/.exec(n)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
}

/** Publish a file by rename, so a reader sees all of it or none of it. */
function writeAtomic(dir: string, name: string, body: string): void {
  const tmp = at(dir, `${name}.tmp`);
  writeFileSync(tmp, `${body}\n`);
  renameSync(tmp, at(dir, name));
}

const genDir = (n: number) => join(ROOT, `gen-${n}`);
const at = (dir: string, name: string) => join(dir, name);

/** Signal one pid; already-gone or not-ours pids are skipped. */
function signalPid(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 0) return;
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone (ESRCH) or not ours to signal: nothing to terminate.
  }
}

/** Test seam: while this file exists the termination witness reports "still alive". */
const WITNESS_GATE_ENV = "DRIVE_PR_FOREGROUND_WAIT_WITNESS_GATE";
const WITNESS_POLL_MS = 100;
/** How often the runner records the running command's tree. */
const TRACK_POLL_MS = testPacing("DRIVE_PR_FOREGROUND_WAIT_TRACK_MS", 2000, 10);
/** How often `wait` re-checks whether the launch is still running. */
const WAIT_POLL_MS = testPacing("DRIVE_PR_FOREGROUND_WAIT_POLL_MS", 2000, 10);

/** The captured targets still live; empty once every one is witnessed dead. */
async function stillLive(
  targets: Target[],
  rows: PsRow[] | null,
  deadline?: number,
): Promise<Target[]> {
  const live = witnessStep(
    targets,
    rows,
    (pid) => {
      if (process.platform !== "win32") signalPid(pid, "SIGKILL");
    },
    killZero,
  );
  if (process.platform === "win32" && rows !== null) {
    await signalIdentityTargets(
      live,
      "SIGKILL",
      deadline === undefined ? {} : { deadline },
    );
  }
  const gate = process.env[WITNESS_GATE_ENV];
  return gate && existsSync(gate)
    ? targets
    : rows === null
      ? live
      : liveOrUnknownTargets(targets, rows);
}

/** The runner deadline, validated exactly as the other deadlines are; `null` when the variable is unusable. */
function deadlineSec(): number | null {
  const read = readTimeoutEnv(DEADLINE_ENV, DEFAULT_DEADLINE_SEC);
  return read.ok ? read.seconds : null;
}

interface StartedRunner {
  runner: ReturnType<typeof spawn>;
  registry: string | undefined;
  entry: string;
}

/** Start and register the supervisor before its launcher returns. */
function startRunner(dir: string, argv: string[], next: number): StartedRunner {
  // A Windows pass cannot rely on a process group after this launcher
  // exits. Publish the runner's creation identity in the pass's registry
  // before returning; the pass can then stop its recorded tree even after
  // Windows has reparented it. A pending registration is unknown, not empty.
  const registry = process.env.JIG_PROCESS_REGISTRY_DIR;
  const entry = `${process.pid}-${next}-${randomUUID()}`;
  if (registry)
    beginProcessRegistration(
      registry,
      entry,
      processCompletionPath(registry, entry),
    );
  const [program = "", ...args] = scriptArgv(driveScript("foreground-wait"), [
    "_run",
    dir,
    entry,
    "--",
    ...argv,
  ]);
  const runner = spawn(program, args, {
    stdio: "ignore",
    cwd: process.cwd(),
    // Bun's Windows subprocess job closes with the launcher. Detachment
    // lets this Bun supervisor survive; its recorded identity keeps it in
    // the pass's cancellation registry. POSIX retains the pass's group.
    detached: process.platform === "win32",
    windowsHide: true,
  });
  runner.unref();
  return { runner, registry, entry };
}

async function anyGenerationRunning(
  gens: number[],
  settled: SettledRecords,
): Promise<boolean> {
  for (const gen of gens) if (await running(genDir(gen), settled)) return true;
  return false;
}

/** The claim is admitted and spawned in one synchronous transaction after all awaits. */
function commitRunnerAdmission(
  dir: string,
  argv: string[],
  next: number,
  settled: SettledRecords,
): StartedRunner | null {
  if (!ownsGenerationLauncher(dir, process.pid)) return null;
  const gens = generations().filter((gen) => genDir(gen) !== dir);
  if (gens.some((gen) => blocksAdmission(genDir(gen), settled))) {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
  for (const gen of gens) rmSync(genDir(gen), { recursive: true, force: true });
  return startRunner(dir, argv, next);
}

/** POSIX records the same opaque start value as cancellation. */
async function launcherStartIdentity(): Promise<string | undefined> {
  if (process.platform === "win32") return undefined;
  const own = (await processTable(undefined, PROCESS_TIME_ZONE))?.find(
    (row) => row.pid === process.pid,
  );
  return own === undefined ? undefined : preciseLinuxIdentity(own).start;
}

async function launch(argv: string[]): Promise<number> {
  if (argv.length === 0) {
    console.error("foreground-wait: launch needs -- <command> [args...]");
    return 2;
  }
  // Refuse a bad deadline before any work starts, never inside the runner.
  if (deadlineSec() === null) {
    console.error(
      `foreground-wait: ${DEADLINE_ENV}=${JSON.stringify(process.env[DEADLINE_ENV])} is not a usable deadline (digits only, positive, at most 2147483 seconds)`,
    );
    return 2;
  }
  mkdirSync(ROOT, { recursive: true });
  // A finished launch is needed by nothing: the tag lets a collector set the
  // directory aside, and `generations()` reads only `gen-<n>` names.
  markDisposable(ROOT);
  const launcherStart = await launcherStartIdentity();
  for (;;) {
    const gens = generations();
    const latest = gens.at(-1);
    const settled: SettledRecords = new Map();
    if (await anyGenerationRunning(gens, settled)) {
      console.error(
        "foreground-wait: an earlier launch is still running — call `wait`, never `launch`",
      );
      return 3;
    }
    const next = (latest ?? 0) + 1;
    try {
      mkdirSync(genDir(next)); // the atomic claim
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    const dir = genDir(next);
    if (
      !claimGenerationLauncher(
        dir,
        process.pid,
        launcherStart,
        PROCESS_TIME_ZONE,
      )
    ) {
      console.error(
        "foreground-wait: launch claim belongs to another launcher; retained its evidence",
      );
      return 3;
    }
    const started = commitRunnerAdmission(dir, argv, next, settled);
    if (started === null) {
      console.error(
        "foreground-wait: an earlier launch remains unresolved; retained its evidence",
      );
      return 3;
    }
    return await handOffToRunner(
      started.runner,
      started,
      {
        commandStarted: () => readPid(dir, "cmd.pid") !== null,
        requestCancel: () => writeAtomic(dir, CANCEL_FILE, "1"),
        result: () => readResult(dir),
        recordFailure: (witnessed, note) =>
          publish(
            dir,
            {
              exitCode: 125,
              signal: null,
              treeWitnessed: witnessed,
              started: false,
              note,
            },
            started.registry,
            started.entry,
          ),
        captureRunnerTree: () =>
          captureProcessTree(started.runner.pid as number),
        endCaptured: async (tree, runnerPid) => {
          if (tree.every((row) => row.pid === runnerPid)) return "none";
          return (await forceIdentityTargetsAndWitness(tree))
            ? "ended"
            : "unconfirmed";
        },
      },
      START_BUDGET_MS,
      `foreground-wait: launched (gen ${next}, runner pid ${started.runner.pid})`,
    );
  }
}

function publish(
  dir: string,
  result: Result,
  registry?: string,
  entry?: string,
): void {
  if (registry && entry) publishProcessCompletion(registry, entry, result);
  writeAtomic(dir, "result.json", JSON.stringify(result));
}

/** Test-only acknowledgment of identities already bound by the runner's tracker. */
function acknowledgeCapture(
  tree: ForegroundTreeState,
  rows: PsRow[] | null,
): void {
  const marker = process.env.DRIVE_PR_FOREGROUND_WAIT_CAPTURE_ACK;
  if (process.env.NODE_ENV === "test" && marker && rows !== null)
    writeFileSync(
      marker,
      JSON.stringify({
        root: tree.root,
        targets: liveTargets(tree.targets, rows),
      }),
    );
}

/** Bind the stable supervisor before any user command is allowed to execute. */
async function bindRunner(): Promise<{
  root: Target;
  rows: Awaited<ReturnType<typeof processTable>>;
} | null> {
  const deadline = currentMs() + CANCEL_BUDGET_MS;
  while (currentMs() < deadline) {
    const rawRows = await processTable(
      Math.max(0.001, Math.min(5, (deadline - currentMs()) / 1000)),
      PROCESS_TIME_ZONE,
    );
    const rows =
      rawRows === null ? null : preciseLinuxSubtree(rawRows, [process.pid]);
    const own = rows?.find(
      (row) =>
        row.pid === process.pid && row.start && !row.stat.startsWith("Z"),
    );
    if (own) return { root: { pid: own.pid, start: own.start }, rows };
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, Math.min(100, deadline - currentMs()))),
    );
  }
  return null;
}

/**
 * A launch whose result names the cancellation never handed its startup off,
 * even when the runner records the command's identity while ending it.
 */
function startupSucceeded(result: Result, startupFailed: boolean): boolean {
  return (
    !startupFailed && result.note?.startsWith(LAUNCH_CANCELLED_NOTE) !== true
  );
}

async function run(
  dir: string,
  argv: string[],
  entry: string | undefined,
): Promise<void> {
  const registry = process.env.JIG_PROCESS_REGISTRY_DIR;
  let registered = false;
  const log = at(dir, "log");
  // Publish a result for a command that was never started.
  const refuse = (note: string): void => {
    try {
      appendFileSync(log, `foreground-wait: ${note}\n`);
    } catch (error) {
      swallow(
        error,
        "could not write foreground startup log; still publishing result",
      );
    }
    publish(
      dir,
      {
        exitCode: 125,
        signal: null,
        treeWitnessed: true,
        started: false,
        startupSucceeded: false,
        note,
      },
      registry,
      entry,
    );
    if (registry && entry) clearPendingProcessRegistration(registry, entry);
  };
  const bound = await bindRunner();
  if (bound === null)
    return refuse(
      "could not establish supervisor ownership; command was not started",
    );
  // The runner records itself before it can create a command. An unwritable
  // record therefore refuses the launch without an unsupervised process tree.
  try {
    writeAtomic(
      dir,
      "runner.identity.json",
      JSON.stringify({
        ...bound.root,
        ...(registry && entry
          ? { resultFile: processCompletionPath(registry, entry) }
          : {}),
      }),
    );
    writeAtomic(dir, "runner.pid", String(process.pid));
  } catch (error) {
    swallow(error, "could not publish foreground supervisor identity");
    return refuse(
      `${LAUNCH_CANCELLED_NOTE}: could not publish runner.pid and its identity (${(error as Error).message})`,
    );
  }
  registered = registerRunnerSnapshot(registry, entry, bound.rows);
  // A launch that gave up on this runner asked it, through this file, not to
  // start the command; it is checked again right after the spawn below.
  if (existsSync(at(dir, CANCEL_FILE)))
    return refuse(`${LAUNCH_CANCELLED_NOTE}: the command was not started`);
  // Output passes through the runner so retention is bounded at the writer.
  const child = spawn(argv[0] as string, argv.slice(1), {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let retained = 0;
  let truncated = false;
  let settled = false;
  // Why the runner is ending the command itself; `null` while it runs free.
  let termination: {
    exitCode: number;
    signal: string | null;
    note: string;
  } | null = null;
  // Captured BEFORE the first signal: once the command dies, its surviving
  // descendants are re-parented and a fresh snapshot no longer reaches them.
  const tree: ForegroundTreeState = {
    root: bound.root,
    targets: [],
    unknown: new Set(),
    unresolved: false,
    unverifiable: false,
  };
  let lastRows: PsRow[] | null = bound.rows;
  let cancellationDeadline: number | undefined;
  const snapshot = async () => {
    const rows = await processTable(
      cancellationDeadline === undefined
        ? 5
        : Math.max(
            0.001,
            Math.min(5, (cancellationDeadline - currentMs()) / 1000),
          ),
      PROCESS_TIME_ZONE,
    );
    return rows === null
      ? null
      : preciseLinuxSubtree(rows, [
          bound.root.pid,
          ...tree.targets.map((target) => target.pid),
        ]);
  };

  let witnessing = false;
  // Tracking and signalling are separate duties. `track` only maintains
  // `tree.targets` — every identity observed under the command, minus those verified
  // dead, so it stays bounded by what is live. Signalling is `terminate`'s job
  // and reaches every live tracked identity, not just newly observed ones.
  // Once the witness owns `tree.targets` (it shrinks it as targets are seen dead),
  // the periodic tracker stands down; only an explicit recapture runs.
  let commandRecorded = false;
  let startupFailed = false;
  const recordCommand = () => {
    if (commandRecorded || termination !== null) return;
    const command = tree.targets.find((target) => target.pid === child.pid);
    if (!command) return;
    try {
      writeAtomic(dir, "cmd.pid", `${command.pid}\n${command.start}`);
      commandRecorded = true;
    } catch (error) {
      swallow(error, "could not publish foreground command identity");
      startupFailed = true;
      void terminate(
        125,
        `${LAUNCH_CANCELLED_NOTE}: could not publish cmd.pid (${(error as Error).message})`,
      );
    }
  };
  let tracking: Promise<void> = Promise.resolve();
  let pendingTracks = 0;
  const track = (recapture = false): Promise<void> => {
    // A slow native enumeration must not accumulate a backlog of periodic
    // reads ahead of the deadline's capture. Coalesce tracking while busy.
    if (!recapture && pendingTracks > 0) return tracking;
    pendingTracks++;
    tracking = tracking
      .then(async () => {
        if (child.pid === undefined || (witnessing && !recapture)) return;
        const rows = await snapshot();
        if (settled) return;
        if (!registered)
          registered = registerRunnerSnapshot(registry, entry, rows);
        lastRows = rows;
        trackForegroundAnchor(rows, tree);
        acknowledgeCapture(tree, rows);
        recordCommand();
      })
      .finally(() => {
        pendingTracks--;
      });
    return tracking;
  };
  const capture = () => track(true);
  // Every tracked identity gets one grace interval before force. POSIX first
  // sends SIGTERM; Windows starts the interval without a cooperative signal.
  // An identity recovered after an unreadable snapshot gets its own full grace.
  const graceStarted = new Map<string, number>();
  const idOf = (t: Target) => `${t.pid}:${t.start}`;
  const beginGrace = () => {
    for (const t of lastRows === null
      ? []
      : liveTargets(tree.targets, lastRows)) {
      if (graceStarted.has(idOf(t))) continue;
      // Windows has no cooperative POSIX TERM: retain the identity and let
      // the witness force termination after the grace.
      if (process.platform !== "win32") signalPid(t.pid, "SIGTERM");
      graceStarted.set(idOf(t), currentMs());
    }
  };
  const timers: NodeJS.Timeout[] = [];
  const settle = (result: Result) => {
    if (settled) return;
    settled = true;
    for (const t of timers) clearTimeout(t);
    try {
      // A terminal report can explicitly retain uncertainty about descendants.
      // Reinstate the pending boundary before publishing that report, even if
      // this runner's own identity was recorded earlier.
      if (registry && entry && result.treeWitnessed !== true)
        beginProcessRegistration(
          registry,
          entry,
          processCompletionPath(registry, entry),
        );
      // A command can start but fail to publish its identity. Keep the
      // handoff outcome in the authority, which may arrive before the public
      // result, so a launcher never reports that failed startup as success.
      publish(
        dir,
        {
          ...result,
          started: true,
          startupSucceeded: startupSucceeded(result, startupFailed),
        },
        registry,
        entry,
      );
      if (registry && entry && result.treeWitnessed === true)
        clearPendingProcessRegistration(registry, entry);
    } catch {
      // The result cannot be written (disk full): `wait` then reports the
      // launch lost (exit 21) once nothing is alive, rather than hanging.
    }
  };
  const armCancellationBudget = (result: Result) => {
    if (cancellationDeadline !== undefined) return;
    cancellationDeadline = currentMs() + CANCEL_BUDGET_MS;
    timers.push(
      setTimeout(() => {
        const reason = termination ?? result;
        forceOwnedChild(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        settle({
          ...reason,
          treeWitnessed: false,
          note: `${reason.note ? `${reason.note}; ` : ""}process-tree cancellation could not be witnessed within its budget; descendants may survive`,
        });
      }, CANCEL_BUDGET_MS),
    );
  };
  // A verified result requires the captured targets to be witnessed dead.
  // Unreadable snapshots withhold verified publication. If the complete tree could not
  // be captured, a later report retains treeWitnessed:false and says so.
  const forceUnresolvedOwnedChild = (): boolean => {
    if (process.platform !== "win32") return false;
    const childRunning = child.exitCode === null && child.signalCode === null;
    const childMissing =
      childRunning && !tree.targets.some((target) => target.pid === child.pid);
    if (!tree.unresolved && !childMissing) return false;
    // A handle can safely end our command while CIM is unavailable, but cannot
    // establish what its unobserved descendants did during that outage.
    tree.unverifiable = true;
    forceOwnedChild(child);
    return childRunning;
  };
  const settleWhenTerminated = (result: Result) => {
    if (settled || witnessing) return;
    witnessing = true;
    let polling = false;
    const poll = setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        // Finish any earlier tracker query before enumerating the anchored
        // workload; a concurrent observer must never become a target.
        await tracking;
        if (settled) return;
        const rows = await snapshot();
        if (settled) return;
        lastRows = rows;
        trackForegroundAnchor(rows, tree);
        const awaitingOwnedExit = forceUnresolvedOwnedChild();
        beginGrace();
        const now = currentMs();
        const due = tree.targets.filter(
          (t) => now - (graceStarted.get(idOf(t)) ?? now) >= KILL_GRACE_MS,
        );
        const waiting = tree.targets.filter((t) => !due.includes(t));
        tree.targets = [
          ...(await stillLive(due, rows, cancellationDeadline)),
          ...(rows === null ? waiting : liveOrUnknownTargets(waiting, rows)),
        ];
        const witnessGate = process.env[WITNESS_GATE_ENV];
        if (
          awaitingOwnedExit ||
          tree.unresolved ||
          rows === null ||
          tree.targets.length > 0 ||
          (witnessGate && existsSync(witnessGate))
        )
          return;
        clearInterval(poll);
        settle(
          tree.unverifiable
            ? {
                ...result,
                treeWitnessed: false,
                note: `${result.note ? `${result.note}; ` : ""}the command's complete process tree could not be witnessed, so descendants may survive`,
              }
            : { ...result, treeWitnessed: true },
        );
      } finally {
        polling = false;
      }
    }, WITNESS_POLL_MS);
    timers.push(poll as unknown as NodeJS.Timeout);
  };
  // Deadline and log failure share the same grace and owned-child fallback.
  // Closing pipes lets the runner keep checking tree identities even when an
  // unobserved descendant inherited those pipes and outlived its parent.
  const terminate = async (
    exitCode: number,
    note: string,
    signal: string | null = null,
  ) => {
    if (termination !== null || settled) return;
    termination = { exitCode, signal, note };
    armCancellationBudget({ exitCode, signal, note });
    try {
      appendFileSync(
        log,
        `foreground-wait: ${note}; terminating the command tree\n`,
      );
    } catch {
      // Best effort: the result's `note` still carries the reason.
    }
    await capture();
    if (settled) return;
    // Begin grace for every verified tracked identity. POSIX sends SIGTERM;
    // Windows allows the same interval before identity-checked force.
    beginGrace();
    // On POSIX, an unreadable capture still allows TERM of our unreaped child.
    // Windows uses the child handle to force it after the grace below.
    if (
      process.platform !== "win32" &&
      tree.unresolved &&
      child.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      signalPid(child.pid, "SIGTERM");
    }
    timers.push(
      setTimeout(() => {
        forceUnresolvedOwnedChild();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        settleWhenTerminated({ exitCode, signal, note });
      }, KILL_GRACE_MS),
    );
  };
  const write = (data: string | Uint8Array) => {
    try {
      appendFileSync(log, data);
      return true;
    } catch (err) {
      void terminate(
        125,
        `could not write the log (${(err as Error).message})`,
      );
      return false;
    }
  };
  const retain = (chunk: Buffer) => {
    if (truncated || termination !== null) return;
    const room = LOG_RETAIN_BYTES - retained;
    if (chunk.length <= room) {
      if (write(chunk)) retained += chunk.length;
      return;
    }
    truncated = true;
    if (!write(chunk.subarray(0, room))) return;
    write(
      `\nforeground-wait: output exceeded ${LOG_RETAIN_BYTES} bytes; the rest is dropped\n`,
    );
  };
  child.stdout?.on("data", retain);
  child.stderr?.on("data", retain);
  // `close` follows `error` for a failed spawn; the first outcome wins.
  child.on("error", (err) => {
    write(`foreground-wait: could not start command: ${err.message}\n`);
    settle({
      exitCode: 127,
      signal: null,
      treeWitnessed: child.pid === undefined,
    });
  });
  child.on("close", async (code, signal) => {
    if (settled) return;
    // The command can exit on SIGTERM while a descendant ignores it, and
    // settling clears the scheduled SIGKILL — so finish the kill here, on the
    // targets captured before signalling, before a terminal result exists.
    if (termination !== null) {
      settleWhenTerminated({
        exitCode: termination.exitCode,
        signal: termination.signal,
        note: termination.note,
      });
      return;
    }
    const exitCode = code ?? (signal ? 128 : 1);
    armCancellationBudget({ exitCode, signal: signal ?? null });
    // Command exit alone is not tree proof. End any descendants the tracker
    // observed through the same grace and witness path, retaining uncertainty
    // when the complete tree could not be captured.
    await capture();
    if (termination !== null) return;
    if (tree.targets.length > 0 || tree.unresolved) {
      void terminate(
        exitCode,
        "the command exited with descendants still running; terminated them",
        signal ?? null,
      );
      return;
    }
    settle({
      exitCode,
      signal: signal ?? null,
      treeWitnessed: !tree.unverifiable && !tree.unresolved,
    });
  });
  const checkLaunchCancellation = () => {
    if (existsSync(at(dir, CANCEL_FILE))) {
      // The command may have started, but without its recorded identity the
      // launcher could not safely hand its supervision off.
      if (!commandRecorded) startupFailed = true;
      void terminate(
        125,
        `${LAUNCH_CANCELLED_NOTE}: the command was ended as it started`,
      );
    }
  };
  // Cancellation is checked independently of process enumeration: a launch
  // still waiting for cmd.pid can time out even while the command is alive.
  checkLaunchCancellation();
  void track();
  timers.push(
    setInterval(() => {
      checkLaunchCancellation();
      void track();
    }, TRACK_POLL_MS) as unknown as NodeJS.Timeout,
  );
  const seconds = deadlineSec() ?? DEFAULT_DEADLINE_SEC;
  armCommandDeadline(seconds, timers, terminate);
}

/** Relay the rest of the log and report a published result. */
function finish(dir: string, result: Result | "unreadable"): number {
  relayLog(dir);
  if (result === "unreadable") {
    console.log("foreground-wait: result file unreadable");
    return 30;
  }
  if (result.note) console.log(`foreground-wait: ${result.note}`);
  if (result.treeWitnessed === false)
    console.log(
      "foreground-wait: process tree remains unverified; new launches are blocked",
    );
  console.log(
    `command-exit: ${result.exitCode}${result.signal ? ` (signal ${result.signal})` : ""}`,
  );
  return result.exitCode === 0 && result.treeWitnessed !== false ? 0 : 30;
}

async function wait(maxSec: number): Promise<number> {
  const latest = generations().at(-1);
  if (latest === undefined) {
    console.error("foreground-wait: no launch on record");
    return 2;
  }
  const dir = genDir(latest);
  const deadline = currentMs() + maxSec * 1000;
  while (
    readResult(dir) === null &&
    (await running(dir)) &&
    currentMs() < deadline
  ) {
    await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
  }
  // Result first, then the log: a published result means the log is complete.
  const result = readResult(dir);
  if (result !== null) return finish(dir, result);
  if (await running(dir)) {
    relayLog(dir);
    console.log("still running — call `wait` again (never `launch`)");
    return 20;
  }
  // A result can land between the read above and `running` seeing it: re-read
  // once the launch is observed not running, before calling it lost.
  const late = readResult(dir);
  if (late !== null) return finish(dir, late);
  reportLost(dir);
  return 21;
}

async function waitCli(args: string[]): Promise<number> {
  const value = args[1] ?? "";
  const n = args.length === 0 ? 540 : Number(value);
  if (
    args.length !== 0 &&
    (args[0] !== "--max-sec" ||
      args.length !== 2 ||
      !/^\d+$/.test(value) ||
      !Number.isSafeInteger(n) ||
      n <= 0 ||
      !Number.isSafeInteger(currentMs() + n * 1000))
  ) {
    console.error(
      "foreground-wait: --max-sec requires a positive whole number of seconds",
    );
    return 2;
  }
  return wait(n);
}

export async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2);
  const sep = rest.indexOf("--");
  const after = sep === -1 ? [] : rest.slice(sep + 1);
  if (cmd === "launch") return refuseUnderCodex() ?? (await launch(after));
  if (cmd === "wait") return waitCli(rest);
  if (cmd === "_run") {
    await run(rest[0] as string, after, rest[1]);
    return 0;
  }
  console.error(
    "usage: foreground-wait.ts launch -- <cmd…> | wait [--max-sec N]",
  );
  return 2;
}

if (import.meta.main) runMain("foreground-wait.ts", main);
