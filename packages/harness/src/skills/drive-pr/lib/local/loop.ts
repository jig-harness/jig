/**
 * The level-1 scheduler of a drive: a person runs it on a pull request with
 * no dispatcher and no hub. Each round it reads the pull request from the
 * forge, decides the next round task (`decide.ts`), builds the order frame a
 * dispatcher would (`frames.ts`), runs it through the round tasks' one entry
 * point (`../round-tasks/run.ts`), publishes the proposal with the person's
 * own credentials (`publish.ts`), and records the round in the ledger and
 * the lease. It repeats until the pull request converges, ends, parks,
 * a person stops it, or the round budget is spent. Its convergence is a read,
 * not a certificate: no conflict, no failed or pending check and no
 * unresolved thread on the head it last read.
 *
 * It imports nothing from the dispatcher, the hub or the old driver.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RoundReply } from "../round-tasks/orders.ts";
import { runRoundTask, type RoundTaskDeps } from "../round-tasks/run.ts";
import { SESSION_LEASE_HELD_EXIT } from "../state/lease.ts";
import { cloneId } from "../state/clone-id.ts";
import { DRIVE_EXIT, TERMINAL_STATES } from "../status/terminal-states.ts";
import { type Decision, decide } from "./decide.ts";
import type { Forge, ForgeWrite, PrView } from "./forge.ts";
import { buildOrder } from "./frames.ts";
import { publish } from "./publish.ts";
import { type LedgerFacts, ledgerOf, type LocalRecords } from "./records.ts";
import { fetchPr } from "./sync.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { currentIso } from "../../../../../../../plugin/shared/time.ts";

/** The drive's exit vocabulary (`plugin/protocol/drive-exits.md`), for the states this loop ends in. */
const LOCAL_EXIT = {
  CONVERGED: DRIVE_EXIT.CONVERGED,
  INDETERMINATE: DRIVE_EXIT.INDETERMINATE,
  POLL_BUDGET_SPENT: TERMINAL_STATES.POLL_BUDGET_SPENT.exitCode,
  PR_NOT_OPEN: DRIVE_EXIT.PR_NOT_OPEN,
  MAX_ROUNDS: DRIVE_EXIT.MAX_ROUNDS,
  HITL_PARKED: DRIVE_EXIT.HITL_PARKED,
  DRIVE_HELD_BY_OTHER_WORKTREE: DRIVE_EXIT.DRIVE_HELD_BY_OTHER_WORKTREE,
  MAILBOX_STOPPED: DRIVE_EXIT.MAILBOX_STOPPED,
  MAILBOX_PAUSE_TIMEOUT: DRIVE_EXIT.MAILBOX_PAUSE_TIMEOUT,
  SESSION_LEASE_HELD: SESSION_LEASE_HELD_EXIT,
  HANGUP: 129,
  INTERRUPTED: 130,
  TERMINATED: 143,
  CONSOLE_BREAK: 149,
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
  /** How long the loop waits for pending checks, mergeability or a mailbox pause before it stops. */
  waitBudgetMs: number;
  pollMs: number;
}

export interface LoopDeps {
  forge: Forge;
  records: LocalRecords;
  task: Omit<RoundTaskDeps, "outputRoot">;
  signal?: AbortSignal;
  /** A stopped round still holds its leases until its process tree is witnessed gone. */
  roundExitUnconfirmed?(): boolean;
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
  ledgerFailure: string | null;
  startedAt: string;
  narrative: string[];
  lastHead: string;
  /** The last round's refusal, `code: reason`, while no later round has published. */
  lastRefusal: string | null;
}

type End = [LocalExitName, string];

async function writeLedger(
  run: Run,
  phase: string,
  end?: { exit: number; personStop?: LedgerFacts["personStop"] },
): Promise<ForgeWrite> {
  // A stopped ledger can close the acquisition after a transient write failure.
  if (end === undefined && run.ledgerFailure !== null)
    return { ok: false, reason: run.ledgerFailure };
  const ownership = await run.deps.records.renew();
  if (!ownership.ok) {
    run.ledgerFailure = ownership.why;
    return { ok: false, reason: ownership.why };
  }
  run.ledgerGeneration += 1;
  const ledger = ledgerOf({
    pr: run.opts.pr,
    generation: run.ledgerGeneration,
    round: run.rounds.length,
    phase,
    headSha: run.lastHead,
    actor: run.deps.records.ctx.actor,
    clone: cloneId(run.deps.records.ctx.stateDir),
    startedAt: run.startedAt,
    narrative: run.narrative.slice(-20),
    ...(end === undefined ? {} : { exit: end.exit }),
    ...(end?.personStop === undefined ? {} : { personStop: end.personStop }),
  });
  const w = await run.deps.forge.writeLedger(run.opts.pr, ledger);
  if (!w.ok) run.ledgerFailure = w.reason;
  return w;
}

async function finish(
  run: Run,
  state: LocalExitName,
  reason: string,
  personStop?: LedgerFacts["personStop"],
): Promise<LoopOutcome> {
  run.narrative.push(`${state}: ${reason}`);
  const written = await writeLedger(run, state.toLowerCase(), {
    exit: LOCAL_EXIT[state],
    ...(personStop === undefined ? {} : { personStop }),
  });
  if (!written.ok) {
    run.deps.log(`ledger not written: ${written.reason}`);
    if (
      state !== "SESSION_LEASE_HELD" &&
      state !== "DRIVE_HELD_BY_OTHER_WORKTREE"
    ) {
      state = "INDETERMINATE";
      reason = `ledger not written: ${written.reason}`;
    }
  }
  const exit = LOCAL_EXIT[state];
  run.deps.log(`${state} (exit ${exit}): ${reason}`);
  return { exit, state, reason, rounds: run.rounds };
}

const SIGNAL_STATES = new Map<string, LocalExitName>([
  ["SIGHUP", "HANGUP"],
  ["SIGINT", "INTERRUPTED"],
  ["SIGTERM", "TERMINATED"],
  ["SIGBREAK", "CONSOLE_BREAK"],
]);

/** Finish through the ledger after any in-flight round has settled. */
function signalEnd(run: Run): Promise<LoopOutcome> | null {
  const signal = run.deps.signal;
  if (!signal?.aborted) return null;
  const name = String(signal.reason);
  return finish(
    run,
    SIGNAL_STATES.get(name) ?? "TERMINATED",
    `received ${name}`,
  );
}

/** The mailbox at a round boundary or a wait: how it ends the run, or `null` to go on. */
async function mailboxEnd(run: Run): Promise<LoopOutcome | null> {
  const { records, clock } = run.deps;
  const pauseDeadline = clock.nowMs() + run.opts.waitBudgetMs;
  for (;;) {
    const signalled = signalEnd(run);
    if (signalled !== null) return signalled;
    const gate = records.gate();
    if (gate.kind === "clear") return null;
    if (gate.kind === "unreadable")
      return finish(
        run,
        "INDETERMINATE",
        `the mailbox does not read: ${gate.why}`,
      );
    if (gate.kind === "stop") {
      await records.ackStop(gate.id);
      return finish(run, "MAILBOX_STOPPED", `stopped by directive ${gate.id}`, {
        at: currentIso(),
        reason: `mailbox stop ${gate.id}`,
      });
    }
    if (clock.nowMs() + run.opts.pollMs > pauseDeadline)
      return finish(
        run,
        "MAILBOX_PAUSE_TIMEOUT",
        `paused by directive ${gate.by} past the wait budget`,
      );
    run.deps.log(`paused by directive ${gate.by}`);
    const renewed = await renewOrEnd(run);
    if (renewed !== null) return renewed;
    await clock.sleep(run.opts.pollMs);
  }
}

/** Renew the lease; the run's end when another session took it over. */
async function renewOrEnd(run: Run): Promise<LoopOutcome | null> {
  const renewed = await run.deps.records.renew();
  if (renewed.ok) return null;
  return finish(run, stateOfExit(renewed.exit), renewed.why);
}

const stateOfExit = (exit: number): LocalExitName =>
  exit === LOCAL_EXIT.DRIVE_HELD_BY_OTHER_WORKTREE
    ? "DRIVE_HELD_BY_OTHER_WORKTREE"
    : "SESSION_LEASE_HELD";

/** Read until the pull request needs no wait, within the wait budget; a person's stop ends the wait. */
async function settledRead(
  run: Run,
): Promise<{ view: PrView; decision: Decision } | { end: LoopOutcome }> {
  const { forge, clock } = run.deps;
  const deadline = clock.nowMs() + run.opts.waitBudgetMs;
  for (;;) {
    const stopped = await mailboxEnd(run);
    if (stopped !== null) return { end: stopped };
    const read = await forge.read(run.opts.pr);
    const signalled = signalEnd(run);
    if (signalled !== null) return { end: await signalled };
    if (!read.ok)
      return { end: await finish(run, "INDETERMINATE", read.reason) };
    const decision = decide(read.view);
    if (decision.kind !== "wait") return { view: read.view, decision };
    if (clock.nowMs() + run.opts.pollMs > deadline)
      return { end: await finish(run, "POLL_BUDGET_SPENT", decision.why) };
    run.deps.log(`waiting: ${decision.why}`);
    const renewed = await renewOrEnd(run);
    if (renewed !== null) return { end: renewed };
    await clock.sleep(run.opts.pollMs);
  }
}

/** Run the loop on `opts.pr` until it ends. */
export async function runLocalLoop(
  opts: LoopOptions,
  deps: LoopDeps,
): Promise<LoopOutcome> {
  try {
    const claimed = await deps.records.claim();
    if (!claimed.ok) {
      const state = stateOfExit(claimed.exit);
      deps.log(`${state} (exit ${claimed.exit}): ${claimed.why}`);
      return { exit: claimed.exit, state, reason: claimed.why, rounds: [] };
    }
    deps.log(`driver generation ${deps.records.generation}`);
    const initial = await deps.forge.ledgerGeneration(opts.pr);
    if (!initial.ok) return admissionFailed(deps, initial.reason);
    const run: Run = {
      // Each run writes under its own driver generation, so no earlier run's output is read.
      opts: {
        ...opts,
        outputRoot: join(opts.outputRoot, `g${deps.records.generation}`),
      },
      deps,
      rounds: [],
      ledgerGeneration: initial.generation,
      ledgerFailure: null,
      startedAt: currentIso(),
      narrative: [],
      lastHead: "",
      lastRefusal: null,
    };
    const ownership = await writeLedger(run, "starting");
    if (!ownership.ok) return admissionFailed(deps, ownership.reason);
    deps.records.admitted();
    return await rounds(run);
  } finally {
    if (!deps.roundExitUnconfirmed?.()) await deps.records.release();
  }
}

function admissionFailed(deps: LoopDeps, failure: string): LoopOutcome {
  const reason = `ledger admission failed: ${failure}`;
  const exit = LOCAL_EXIT.INDETERMINATE;
  deps.log(`INDETERMINATE (exit ${exit}): ${reason}`);
  return { exit, state: "INDETERMINATE", reason, rounds: [] };
}

/** How a round boundary that read the pull request ends the run; `null` to run the decided task. */
function boundaryEnd(
  run: Run,
  view: PrView,
  decision: Decision,
  lastSignature: string,
): End | null {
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
      run.lastRefusal ??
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
  let lastSignature = "";
  for (;;) {
    const read = await settledRead(run);
    if ("end" in read) return read.end;
    const { view, decision } = read;
    run.lastHead = view.headSha;
    const end = boundaryEnd(run, view, decision, lastSignature);
    if (end !== null) return finish(run, ...end);
    if (decision.kind !== "task") continue;
    const ownership = await writeLedger(run, decision.task);
    if (!ownership.ok) return finish(run, "INDETERMINATE", ownership.reason);
    lastSignature = signatureOf(view, decision);
    const fetched = await fetchPr(run.opts.workspace, view, run.deps.signal);
    const signalled = signalEnd(run);
    if (signalled !== null) return signalled;
    if (fetched !== null)
      run.deps.log(`the round goes on unfetched: ${fetched}`);
    const ended = await oneRound(run, view, decision.task);
    if (ended !== null) return ended;
  }
}

function resolvedReplyThreads(
  reply: Extract<RoundReply, { kind: "review.proposed" }>,
  outputRoot: string,
): Set<string> {
  const ref = reply.payload.artifacts.find((a) => a.kind === "review-reply");
  if (ref === undefined) return new Set();
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(outputRoot, ref.relativePath), "utf8"),
    );
    if (!isRecord(parsed) || !Array.isArray(parsed.replies)) return new Set();
    return new Set(
      parsed.replies.flatMap((r) =>
        isRecord(r) && typeof r.threadId === "string" && r.resolve === true
          ? [r.threadId]
          : [],
      ),
    );
  } catch {
    return new Set();
  }
}

/** The threads a review round's outcomes leave to a person. */
function leftToPerson(reply: RoundReply, outputRoot: string): string[] {
  if (reply.kind !== "review.proposed") return [];
  const resolved = reply.payload.threadOutcomes.some(
    (t) => t.disposition === "rejected",
  )
    ? resolvedReplyThreads(reply, outputRoot)
    : undefined;
  const left = reply.payload.threadOutcomes.filter(
    (t) =>
      t.disposition === "deferred" ||
      t.disposition === "needs-human" ||
      (t.disposition === "rejected" && !resolved?.has(t.threadId)),
  );
  return left.map((t) => `${t.threadId} (${t.disposition})`);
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
  let heartbeat = Promise.resolve();
  const timer = setInterval(() => {
    heartbeat = heartbeat
      .then(async () => {
        const renewed = await deps.records.renew();
        if (!renewed.ok) deps.log(`lease renewal refused: ${renewed.why}`);
      })
      .catch((error: unknown) =>
        deps.log(`lease renewal failed: ${String(error)}`),
      );
  }, 15_000);
  let result: Awaited<ReturnType<typeof runRoundTask>>;
  try {
    result = await runRoundTask(order, {
      ...deps.task,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      outputRoot: opts.outputRoot,
    });
  } finally {
    clearInterval(timer);
    await heartbeat;
  }
  const reply = result.reply;
  run.rounds.push({
    round,
    task,
    headSha: view.headSha,
    exit: result.exit,
    reply,
  });
  if (deps.roundExitUnconfirmed?.()) return retainUnconfirmedRound(run);
  const signalled = signalEnd(run);
  if (signalled !== null) return signalled;
  if (reply === null)
    return finish(
      run,
      "INDETERMINATE",
      result.error ?? `the round task exited ${result.exit}`,
    );
  if (reply.kind === "worker.refused") {
    const refusal = `${reply.payload.code}: ${reply.payload.reason}`;
    run.narrative.push(`round ${round} ${task} refused: ${refusal}`);
    deps.log(`round ${round} refused: ${refusal}`);
    run.lastRefusal = refusal;
    return reply.payload.code === "stale-revision"
      ? null
      : finish(run, "HITL_PARKED", refusal);
  }
  return published(run, { round, task, order, reply });
}

function retainUnconfirmedRound(run: Run): LoopOutcome {
  const reason =
    "the round's process tree did not confirm exit; ledger and leases retained";
  run.deps.log(reason);
  return {
    exit: LOCAL_EXIT.INDETERMINATE,
    state: "INDETERMINATE",
    reason,
    rounds: run.rounds,
  };
}

async function published(
  run: Run,
  r: {
    round: number;
    task: string;
    order: ReturnType<typeof buildOrder>;
    reply: Exclude<RoundReply, { kind: "worker.refused" }>;
  },
): Promise<LoopOutcome | null> {
  const { opts, deps } = run;
  const out = await publish(
    r.reply,
    r.order,
    {
      workspace: opts.workspace,
      outputRoot: opts.outputRoot,
      checkOwnership: async () => {
        const stopped = {
          ok: false,
          reason: "the driver received a stop signal",
        } as const;
        if (deps.signal?.aborted) return stopped;
        const ownership = await writeLedger(run, r.task);
        return deps.signal?.aborted ? stopped : ownership;
      },
      pushHeld: () => deps.records.pushHeld(),
    },
    deps.forge,
  );
  const signalled = signalEnd(run);
  if (signalled !== null) return signalled;
  if (!out.ok) return finish(run, "INDETERMINATE", out.reason);
  run.lastRefusal = null;
  run.narrative.push(`round ${r.round} ${r.task}: ${r.reply.payload.summary}`);
  const left = [
    ...out.held.map(
      (id) =>
        `${id} (a severe finding: a person must decide it or confirm its severity; nothing was posted there)`,
    ),
    ...leftToPerson(r.reply, opts.outputRoot),
  ];
  if (left.length > 0)
    return finish(
      run,
      "HITL_PARKED",
      `review threads left to a person: ${left.join(", ")}`,
    );
  const written = await writeLedger(run, r.task);
  return written.ok ? null : finish(run, "INDETERMINATE", written.reason);
}
