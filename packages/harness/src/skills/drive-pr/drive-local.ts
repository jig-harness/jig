#!/usr/bin/env bun
/**
 * Drive one pull request at level 1: a person runs the loop on work no
 * dispatcher or hub manages. Each round reads the pull request, runs the one
 * round task it needs (conflict repair, CI repair or review comments) through
 * the same entry point a dispatcher calls, publishes the proposal with the
 * person's own `gh` and `git` credentials, and records the round in the
 * drive ledger and the session lease (`lib/local/loop.ts`).
 *
 * Usage:
 *   drive-local.ts <PR> [--harness NAME] [--max-rounds N] [--model M] [--round-timeout-min N]
 *                  [--wait-min N] [--pass-args "W"] [--dry-run | --detach]
 *
 *   --harness NAME       the round agent (the current harness, else Claude Code)
 *   --max-rounds N        the round budget (default `drive.max_rounds`, else 10)
 *   --model M             the model each round's agent runs on (default: the
 *                         agent's own default)
 *   --round-timeout-min N how long one round task may run (default 60)
 *   --wait-min N          how long to wait for pending checks or a mailbox
 *                         pause (default 30)
 *   --pass-args "W"       extra Claude Code arguments for this run, overriding
 *                         drive.pass_args. Codex uses drive.codex_pass_args.
 *   --dry-run             read the pull request once, print the next round
 *                         task, and change nothing
 *   --detach              start the local loop in its own session, wait up to
 *                         `DRIVE_PR_ARM_CONFIRM_SEC` (default 45) until it is
 *                         admitted or ends, and print JSON: `status` (`armed`,
 *                         `already-live`, `finished`, `unconfirmed` or
 *                         `failed`), `reason`, `pid`, `log` and `tail`. Exits
 *                         with the loop's code when it ended. An existing
 *                         loop that cannot be confirmed returns 1.
 *
 * Exit codes, from the drive's vocabulary (`plugin/protocol/drive-exits.md`):
 *   0  CONVERGED: no conflict, failed or pending check, or unresolved review
 *      thread on the head it last read (a read, not the driver's certificate)
 *   1  INDETERMINATE: a read, a round task or a publication failed
 *   2  UNSUPPORTED_CLI: arguments it cannot use
 *   4  POLL_BUDGET_SPENT: checks or mergeability stayed pending past --wait-min
 *   5  PR_NOT_OPEN: the pull request is merged or closed
 *   6  MAX_ROUNDS: the round budget is spent
 *   8  HITL_PARKED: a round task refused, a round changed nothing, or review
 *      threads were left to a person
 *   11 SESSION_LEASE_HELD: another live session of this working tree holds it
 *   13 DRIVE_HELD_BY_OTHER_WORKTREE: another working tree's live lease holds it
 *   18 MAILBOX_STOPPED: a person's mailbox stop (`drives.ts --stop`) ended it
 *   19 MAILBOX_PAUSE_TIMEOUT: a mailbox pause outlasted --wait-min
 *   130/143  SIGINT/SIGTERM: cancelled the active round and closed the ledger
 */
import { join } from "node:path";
import { registerSignalHandler } from "../../../../../plugin/shared/cleanup.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";
import {
  fail,
  positiveIntArg,
  runMain,
  sleep,
  testPacing,
} from "../../../../../plugin/shared/drive/cli.ts";
import { decide } from "./lib/local/decide.ts";
import { runLocalRoundAgent } from "./lib/local/ledger-recovery.ts";
import { ghForge } from "./lib/local/gh-forge.ts";
import { runLocalLoop } from "./lib/local/loop.ts";
import { localRecords } from "./lib/local/records.ts";
import {
  codexBypassSetting,
  DEFAULT_MAX_ROUNDS,
  maxRoundsSetting,
} from "../../../../../plugin/shared/drive/overlay.ts";
import {
  harnessPassArgs,
  PassArgsUsageError,
  sessionVendor,
} from "./lib/pass-args.ts";
import { commandAgent } from "./lib/round-tasks/agent.ts";
import {
  defaultHarness,
  harnessFor,
  isHarnessName,
  type HarnessName,
} from "../../../../../plugin/shared/agent-harness/index.ts";
import { resolveActor, worktreeRoot } from "./lib/state/actor.ts";
import { driverMailboxDir } from "./lib/state/mailbox-stop.ts";
import { resolveStateDir } from "./lib/state/store.ts";
import { confirmSeconds } from "./lib/detached-drive.ts";
import { boundOwnOutput } from "./lib/detached-output.ts";
import { launchLocalLoop } from "./lib/local/detach.ts";
import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import { driveScript, scriptArgv } from "./lib/scripts.ts";

const USAGE = [
  'usage: drive-local.ts <PR> [--harness NAME] [--max-rounds N] [--model M] [--round-timeout-min N] [--wait-min N] [--pass-args "W"] [--dry-run | --detach]',
];

interface Args {
  pr: number;
  harness: HarnessName;
  maxRounds: number | undefined;
  model: string;
  roundTimeoutMin: number;
  waitMin: number;
  passArgs: string | undefined;
  dryRun: boolean;
  detachAt: number[];
}

const INTEGER_FLAGS = new Map<
  string,
  [keyof Pick<Args, "maxRounds" | "roundTimeoutMin" | "waitMin">, number]
>([
  ["--max-rounds", ["maxRounds", 1000]],
  ["--round-timeout-min", ["roundTimeoutMin", 24 * 60]],
  ["--wait-min", ["waitMin", 24 * 60]],
]);

function parseArgs(argv: string[]): Args {
  const args: Args = {
    pr: 0,
    harness: sessionVendor(process.env) ?? defaultHarness().name,
    maxRounds: undefined,
    model: "default",
    roundTimeoutMin: 60,
    waitMin: 30,
    passArgs: undefined,
    dryRun: false,
    detachAt: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const integer = INTEGER_FLAGS.get(a);
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--detach") args.detachAt.push(i);
    else if (integer !== undefined)
      args[integer[0]] = positiveIntArg(a, argv[++i], integer[1], USAGE);
    else if (a === "--pass-args") args.passArgs = flagValue(a, argv[++i], true);
    else if (a === "--model") args.model = flagValue(a, argv[++i], false);
    else if (a === "--harness") args.harness = harnessName(argv[++i]);
    else if (/^\d+$/.test(a) && args.pr === 0)
      args.pr = positiveIntArg("<PR>", a, 99_999_999, USAGE);
    else fail(2, `unknown argument: ${a}`, ...USAGE);
  }
  if (args.pr === 0) fail(2, "name the pull request by number", ...USAGE);
  return args;
}

/** A flag's value; `--pass-args ""` is a value (no pass args), an empty model is not. */
function flagValue(
  flag: string,
  v: string | undefined,
  blankOk: boolean,
): string {
  if (v === undefined || (v === "" && !blankOk))
    fail(2, `${flag} takes a value`, ...USAGE);
  return v;
}

function harnessName(value: string | undefined): HarnessName {
  if (!isHarnessName(value))
    fail(2, "--harness requires a registered harness", ...USAGE);
  return value;
}

function roundAgentOptions(args: Args) {
  try {
    return {
      vendor: args.harness,
      passArgs: harnessPassArgs(args.passArgs, args.harness).words,
      bypass:
        harnessFor(args.harness).capabilities.bypassOptIn &&
        codexBypassSetting(),
    };
  } catch (error) {
    if (error instanceof PassArgsUsageError) fail(2, error.message, ...USAGE);
    throw error;
  }
}

async function detachLocal(pr: number, argv: string[]): Promise<number> {
  const cwd = await worktreeRoot();
  const { report, exit } = await launchLocalLoop({
    pr: String(pr),
    argv: scriptArgv(driveScript("drive-local"), argv, cwd),
    cwd,
    stateDir: await resolveStateDir(),
    confirmMs: confirmSeconds() * 1000,
  });
  console.log(formatJson(report));
  console.error(`drive-local: ${report.status} — ${report.reason}`);
  return exit;
}

export async function executeDriveLocal(): Promise<number> {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  const agent = roundAgentOptions(args);
  if (args.detachAt.length > 0) {
    if (args.dryRun)
      fail(2, "--detach and --dry-run cannot be combined", ...USAGE);
    return detachLocal(
      args.pr,
      argv.filter((_, i) => !args.detachAt.includes(i)),
    );
  }
  boundOwnOutput();
  const forge = await ghForge();
  if (args.dryRun) {
    const read = await forge.read(args.pr);
    if (!read.ok) {
      console.error(`drive-local: ${read.reason}`);
      return 1;
    }
    console.log(JSON.stringify(decide(read.view)));
    return 0;
  }
  return driveInSession(args, forge, agent);
}

async function driveInSession(
  args: Args,
  forge: Awaited<ReturnType<typeof ghForge>>,
  agent: ReturnType<typeof roundAgentOptions>,
): Promise<number> {
  const cancellation = new AbortController();
  const result = driveLoop(args, forge, agent, cancellation.signal);
  using _signals = registerSignalHandler(async (signal) => {
    cancellation.abort(signal);
    await result;
  });
  return await result;
}

async function driveLoop(
  args: Args,
  forge: Awaited<ReturnType<typeof ghForge>>,
  agent: ReturnType<typeof roundAgentOptions>,
  signal: AbortSignal,
): Promise<number> {
  // This process is the drive's session, admitted as a driver's is: its pid
  // spans every round and ends when the drive does.
  process.env.DRIVE_PR_SESSION = String(process.pid);
  const workspace = await worktreeRoot();
  const stateDir = await resolveStateDir();
  const records = localRecords({
    stateDir,
    pr: args.pr,
    actor: await resolveActor(),
    worktree: workspace,
    mailboxDir: driverMailboxDir(workspace),
  });
  const clock = {
    nowMs: currentMs,
    sleep: (ms: number) => sleep(ms / 1000, signal),
  };
  let roundExitUnconfirmed = false;
  const outcome = await runLocalLoop(
    {
      pr: args.pr,
      workspace,
      outputRoot: join(stateDir, "local-rounds", String(args.pr)),
      model: args.model,
      maxRounds: args.maxRounds ?? maxRoundsSetting() ?? DEFAULT_MAX_ROUNDS,
      roundTimeoutMs: args.roundTimeoutMin * 60_000,
      waitBudgetMs: args.waitMin * 60_000,
      pollMs: testPacing("DRIVE_PR_LOCAL_POLL_SEC", 30, 1) * 1000,
    },
    {
      forge,
      records,
      task: {
        agent: commandAgent(currentMs, {
          ...agent,
          signal,
          runner: (argv, options) =>
            runLocalRoundAgent(argv, options, () => {
              roundExitUnconfirmed = true;
            }),
        }),
        nowMs: currentMs,
      },
      signal,
      roundExitUnconfirmed: () => roundExitUnconfirmed,
      clock,
      log: (line) => console.log(`drive-local: ${line}`),
    },
  );
  return outcome.exit;
}

if (import.meta.main) runMain("drive-local.ts", executeDriveLocal);
