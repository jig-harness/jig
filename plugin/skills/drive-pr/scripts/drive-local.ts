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
 *   drive-local.ts <PR> [--max-rounds N] [--model M] [--round-timeout-min N]
 *                  [--wait-min N] [--dry-run]
 *
 *   --max-rounds N        the round budget (default `drive.max_rounds`, else 10)
 *   --model M             the model each round's agent runs on (default: the
 *                         agent's own default)
 *   --round-timeout-min N how long one round task may run (default 60)
 *   --wait-min N          how long to wait for pending checks (default 30)
 *   --dry-run             read the pull request once, print the next round
 *                         task, and change nothing
 *
 * Exit codes, from the drive's vocabulary (`plugin/protocol/drive-exits.md`):
 *   0  CONVERGED: no conflict, failed check or open review thread is left
 *   1  INDETERMINATE: a read, a round task or a publication failed
 *   2  UNSUPPORTED_CLI: arguments it cannot use
 *   4  POLL_BUDGET_SPENT: checks or mergeability stayed pending past --wait-min
 *   5  PR_NOT_OPEN: the pull request is merged or closed
 *   6  MAX_ROUNDS: the round budget is spent
 *   8  HITL_PARKED: a round task refused, or a round changed nothing
 *   13 DRIVE_HELD_BY_OTHER_WORKTREE: another working tree's live lease holds it
 *   18 MAILBOX_STOPPED: a person's mailbox stop (`drives.ts --stop`) ended it
 */
import { join } from "node:path";
import { currentMs } from "../../../shared/time.ts";
import { fail, positiveIntArg, runMain } from "./lib/cli.ts";
import { decide } from "./lib/local/decide.ts";
import { ghForge } from "./lib/local/gh-forge.ts";
import { runLocalLoop } from "./lib/local/loop.ts";
import { localRecords } from "./lib/local/records.ts";
import { DEFAULT_MAX_ROUNDS, maxRoundsSetting } from "./lib/overlay.ts";
import { commandAgent } from "./lib/round-tasks/agent.ts";
import { resolveActor, worktreeRoot } from "./lib/state/actor.ts";
import { driverMailboxDir } from "./lib/state/mailbox-stop.ts";
import { resolveStateDir } from "./lib/state/store.ts";

const USAGE = [
  "usage: drive-local.ts <PR> [--max-rounds N] [--model M] [--round-timeout-min N] [--wait-min N] [--dry-run]",
];

interface Args {
  pr: number;
  maxRounds: number | undefined;
  model: string;
  roundTimeoutMin: number;
  waitMin: number;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    pr: 0,
    maxRounds: undefined,
    model: "default",
    roundTimeoutMin: 60,
    waitMin: 30,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--max-rounds")
      args.maxRounds = positiveIntArg(a, argv[++i], 1000, USAGE);
    else if (a === "--round-timeout-min")
      args.roundTimeoutMin = positiveIntArg(a, argv[++i], 24 * 60, USAGE);
    else if (a === "--wait-min")
      args.waitMin = positiveIntArg(a, argv[++i], 24 * 60, USAGE);
    else if (a === "--model") {
      const m = argv[++i];
      if (m === undefined || m === "")
        fail(2, "--model takes a model", ...USAGE);
      args.model = m;
    } else if (/^\d+$/.test(a) && args.pr === 0)
      args.pr = positiveIntArg("<PR>", a, 99_999_999, USAGE);
    else fail(2, `unknown argument: ${a}`, ...USAGE);
  }
  if (args.pr === 0) fail(2, "name the pull request by number", ...USAGE);
  return args;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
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
    sleep: (ms: number) => Bun.sleep(ms),
  };
  const outcome = await runLocalLoop(
    {
      pr: args.pr,
      workspace,
      outputRoot: join(stateDir, "local-rounds", String(args.pr)),
      model: args.model,
      maxRounds: args.maxRounds ?? maxRoundsSetting() ?? DEFAULT_MAX_ROUNDS,
      roundTimeoutMs: args.roundTimeoutMin * 60_000,
      waitBudgetMs: args.waitMin * 60_000,
      pollMs: 30_000,
    },
    {
      forge,
      records,
      task: { agent: commandAgent(currentMs), nowMs: currentMs },
      clock,
      log: (line) => console.log(`drive-local: ${line}`),
    },
  );
  return outcome.exit;
}

if (import.meta.main) runMain("drive-local.ts", main);
