/**
 * The level-1 scheduler of a drive: a person runs it on a pull request with
 * no dispatcher and no hub. Each round it reads the pull request from the
 * forge, decides the next round task (`decide.ts`), builds the order frame a
 * dispatcher would (`frames.ts`), runs it through the round tasks' one entry
 * point (`../round-tasks/run.ts`), publishes the proposal with the person's
 * own credentials (`publish.ts`), and records the round in the ledger and
 * the lease. It repeats until the pull request converges, ends, parks,
 * a person stops it, or the round budget is spent.
 *
 * It imports nothing from the dispatcher, the hub or the old driver.
 */
import type { RoundReply } from "../round-tasks/orders.ts";
import { runRoundTask, type RoundTaskDeps } from "../round-tasks/run.ts";
import { type Decision, decide } from "./decide.ts";
import type { Forge, PrView } from "./forge.ts";
import { buildOrder } from "./frames.ts";
import { publish } from "./publish.ts";
import { type LedgerFacts, ledgerOf, type LocalRecords } from "./records.ts";
import { currentIso } from "../../../../../shared/time.ts";

/** The drive's exit vocabulary (`plugin/protocol/drive-exits.md`), for the states this loop ends in. */
export const LOCAL_EXIT = {
  CONVERGED: 0,
  INDETERMINATE: 1,
  POLL_BUDGET_SPENT: 4,
  PR_NOT_OPEN: 5,
  MAX_ROUNDS: 6,
  HITL_PARKED: 8,
  DRIVE_HELD_BY_OTHER_WORKTREE: 13,
  MAILBOX_STOPPED: 18,
} as const;

export type LocalExitName = keyof typeof LOCAL_EXIT;

export interface LoopOptions {
  pr: number;
  workspace: string;
  /** Where each round's snapshot and artifacts go (`r<round>/`). */
  outputRoot: string;
  model: string;
  maxRounds: number;
  /** How long one round task may run. */
  roundTimeoutMs: number;
  /** How long the loop waits for pending checks or mergeability before it stops. */
  waitBudgetMs: number;
  pollMs: number;
}

export interface LoopDeps {
  forge: Forge;
  records: LocalRecords;
  task: Omit<RoundTaskDeps, "outputRoot">;
  clock: { nowMs(): number; sleep(ms: number): Promise<void> };
  log(line: string): void;
}

/** One round as the loop ran it. */
export interface RoundRecord {
  round: number;
  task: string;
  headSha: string;
  exit: number;
  reply: RoundReply | null;
}

export interface LoopOutcome {
  exit: number;
  state: LocalExitName;
  reason: string;
  rounds: RoundRecord[];
}

interface Run {
  opts: LoopOptions;
  deps: LoopDeps;
  rounds: RoundRecord[];
  ledgerGeneration: number;
  startedAt: string;
  narrative: string[];
  lastHead: string;
}

async function writeLedger(
  run: Run,
  phase: string,
  end?: { exit: number; personStop?: LedgerFacts["personStop"] },
): Promise<void> {
  run.ledgerGeneration += 1;
  const ledger = ledgerOf({
    pr: run.opts.pr,
    generation: run.ledgerGeneration,
    round: run.rounds.length,
    phase,
    headSha: run.lastHead,
    actor: run.deps.records.ctx.actor,
    clone: run.deps.records.ctx.stateDir,
    startedAt: run.startedAt,
    narrative: run.narrative.slice(-20),
    ...(end === undefined ? {} : { exit: end.exit }),
    ...(end?.personStop === undefined ? {} : { personStop: end.personStop }),
  });
  const w = await run.deps.forge.writeLedger(run.opts.pr, ledger);
  if (!w.ok) run.deps.log(`ledger not written: ${w.reason}`);
}

async function finish(
  run: Run,
  state: LocalExitName,
  reason: string,
  personStop?: LedgerFacts["personStop"],
): Promise<LoopOutcome> {
  const exit = LOCAL_EXIT[state];
  run.narrative.push(`${state}: ${reason}`);
  run.deps.log(`${state} (exit ${exit}): ${reason}`);
  await writeLedger(run, state.toLowerCase(), {
    exit,
    ...(personStop === undefined ? {} : { personStop }),
  });
  return { exit, state, reason, rounds: run.rounds };
}

/** Read until the pull request needs no wait, within the wait budget. */
async function settledRead(
  run: Run,
): Promise<
  { view: PrView; decision: Decision } | { fail: LocalExitName; reason: string }
> {
  const { forge, clock } = run.deps;
  const deadline = clock.nowMs() + run.opts.waitBudgetMs;
  for (;;) {
    const read = await forge.read(run.opts.pr);
    if (!read.ok) return { fail: "INDETERMINATE", reason: read.reason };
    const decision = decide(read.view);
    if (decision.kind !== "wait") return { view: read.view, decision };
    if (clock.nowMs() + run.opts.pollMs > deadline)
      return { fail: "POLL_BUDGET_SPENT", reason: decision.why };
    run.deps.log(`waiting: ${decision.why}`);
    run.deps.records.renew();
    await clock.sleep(run.opts.pollMs);
  }
}

/** Run the loop on `opts.pr` until it ends. */
export async function runLocalLoop(
  opts: LoopOptions,
  deps: LoopDeps,
): Promise<LoopOutcome> {
  const claimed = deps.records.claim();
  if (!claimed.ok)
    return {
      exit: LOCAL_EXIT.DRIVE_HELD_BY_OTHER_WORKTREE,
      state: "DRIVE_HELD_BY_OTHER_WORKTREE",
      reason: `another working tree drives this pull request: ${claimed.holder}`,
      rounds: [],
    };
  deps.log(`driver generation ${deps.records.generation}`);
  const run: Run = {
    opts,
    deps,
    rounds: [],
    ledgerGeneration: await deps.forge.ledgerGeneration(opts.pr),
    startedAt: currentIso(),
    narrative: [],
    lastHead: "",
  };
  try {
    return await rounds(run);
  } finally {
    deps.records.release();
  }
}

/** How a round boundary that read the pull request ends the run; `null` to run the decided task. */
function boundaryEnd(
  run: Run,
  view: PrView,
  decision: Decision,
  lastSignature: string,
): [LocalExitName, string] | null {
  if (decision.kind === "ended")
    return ["PR_NOT_OPEN", `the pull request is ${decision.why}`];
  if (decision.kind === "converged")
    return ["CONVERGED", "no conflict, failed check or open thread is left"];
  if (decision.kind !== "task") return ["INDETERMINATE", "no decision"];
  if (run.rounds.length >= run.opts.maxRounds)
    return ["MAX_ROUNDS", `${run.opts.maxRounds} rounds ran`];
  if (signatureOf(view, decision) === lastSignature)
    return [
      "HITL_PARKED",
      `the last ${decision.task} round left the pull request where it was`,
    ];
  return null;
}

/** What a round works on: a second round with the same signature made no progress. */
function signatureOf(view: PrView, decision: Decision): string {
  return decision.kind === "task"
    ? `${decision.task}:${view.headSha}:${decision.targets.join(",")}`
    : decision.kind;
}

async function rounds(run: Run): Promise<LoopOutcome> {
  const { deps } = run;
  let lastSignature = "";
  for (;;) {
    const stop = deps.records.stopRequested();
    if (stop !== null) {
      await deps.records.ackStop(stop);
      return finish(run, "MAILBOX_STOPPED", `stopped by directive ${stop}`, {
        at: currentIso(),
        reason: `mailbox stop ${stop}`,
      });
    }
    const read = await settledRead(run);
    if ("fail" in read) return finish(run, read.fail, read.reason);
    const { view, decision } = read;
    run.lastHead = view.headSha;
    const end = boundaryEnd(run, view, decision, lastSignature);
    if (end !== null) return finish(run, ...end);
    if (decision.kind !== "task") continue;
    lastSignature = signatureOf(view, decision);
    const ended = await oneRound(run, view, decision.task);
    if (ended !== null) return ended;
  }
}

async function oneRound(
  run: Run,
  view: PrView,
  task: Extract<Decision, { kind: "task" }>["task"],
): Promise<LoopOutcome | null> {
  const { opts, deps } = run;
  const round = run.rounds.length + 1;
  const now = deps.clock.nowMs();
  const order = buildOrder({
    view,
    task,
    round,
    workspace: opts.workspace,
    outputRoot: opts.outputRoot,
    model: opts.model,
    deadlineAtMs: now + opts.roundTimeoutMs,
    observedAtMs: now,
  });
  deps.log(`round ${round}: ${task} on ${view.headSha.slice(0, 12)}`);
  const result = await runRoundTask(order, {
    ...deps.task,
    outputRoot: opts.outputRoot,
  });
  const reply = result.reply;
  run.rounds.push({
    round,
    task,
    headSha: view.headSha,
    exit: result.exit,
    reply,
  });
  if (reply === null)
    return finish(
      run,
      "INDETERMINATE",
      result.error ?? `the round task exited ${result.exit}`,
    );
  if (reply.kind === "worker.refused") {
    run.narrative.push(`round ${round} ${task} refused: ${reply.payload.code}`);
    if (reply.payload.code === "stale-revision") return null;
    return finish(
      run,
      "HITL_PARKED",
      `${reply.payload.code}: ${reply.payload.reason}`,
    );
  }
  const published = await publish(reply, order, opts, deps.forge);
  if (!published.ok) return finish(run, "INDETERMINATE", published.reason);
  run.narrative.push(`round ${round} ${task}: ${reply.payload.summary}`);
  deps.records.renew();
  await writeLedger(run, task);
  return null;
}
