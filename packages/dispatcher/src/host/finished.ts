// Scope: the outcome and remaining lease an execution hands to its publisher.
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { WorkResultRequest } from "@jig/protocol/contract";
import { whileSaved } from "../publisher/recovery.ts";
import type { HostPorts, LaunchLedger } from "./attempt.ts";
import type { HostConfig, Runner } from "./config.ts";
import type { Answer, HarnessSession, Order } from "./harness.ts";
import type { Grant, HostHub, ReleaseReason } from "./hub.ts";
import type { KeptLease } from "./lease.ts";
import type { AttemptRunners } from "./runners.ts";
import type { Seat } from "./seats.ts";
import type { Offer, Refused, Slot } from "./slot.ts";
import {
  endAfterUndo,
  type HeldClaim,
  type UndoClaim,
} from "./tracker-port.ts";
import { type Measured, measuredIn } from "./usage.ts";
import { OUTPUT, WORKSPACE } from "./workspace.ts";

/** A finished attempt whose lease is still held. */
export interface Finished {
  readonly offer: Offer;
  readonly grant: Grant;
  readonly answer: Answer;
  readonly executionMeta?: NonNullable<
    WorkResultRequest["payload"]["executionMeta"]
  >;
  /** What the attempt used, when the harness says. */
  readonly measured?: Measured | undefined;
  /** What the issue's description said when the attempt read it first. */
  readonly description?: string;
  /** What the agent left, if it proposed. It outlives the attempt. */
  readonly files: string;
  /** Ends when the attempt may do nothing more. */
  readonly signal: AbortSignal;
  /** Why the attempt may not act now, although it is not over. */
  readonly obstacle: KeptLease["obstacle"];
  /** Ask the hub about the lease now. */
  readonly recheck: KeptLease["renewNow"];
  /** Aborts when a lease state change may unblock publication. */
  readonly leaseWake?: KeptLease["wakeSignal"];
  /** Told each time the disk took a note of what the publication waits for. */
  readonly noted?: () => void;
  /** Told once the Hub holds the proposal. */
  readonly proposed?: () => void;
}

/** What the host does with an attempt whose agent has ended. */
export interface FinishPorts {
  /** Publish what an attempt proposed and tell the hub its result. Returns
   * early when the attempt's signal ends. */
  readonly finish: (finished: Finished) => Promise<void>;
  /** Keep the question that an attempt ended with, before anything else is
   * done, so that no end of this process loses it. The Hub is told by `finish`,
   * or by the next process of this host. */
  readonly asked?: (
    held: Pick<Finished, "offer" | "grant">,
    answer: Extract<Answer, { kind: "asked" }>,
  ) => void;
  /** Take the room on disk for the result of an agent, before it starts. */
  readonly expects?: (held: Pick<Finished, "offer" | "grant">) => void;
  /** Keep the result that an agent ended with, before its session ends, so that
   * the next process of this host can publish it. Called again with what is
   * known of the run once the session ended. */
  readonly proposed?: (
    held: Pick<Finished, "offer" | "grant">,
    answer: Extract<Answer, { kind: "proposed" }>,
    known?: Pick<Finished, "executionMeta" | "description">,
  ) => void;
  /** Tell the Hub of a refusal that an earlier process left in its slot. False
   * when the Hub does not take it. */
  readonly refused?: (
    held: Pick<Finished, "offer" | "grant">,
    refused: Refused,
    signal: AbortSignal,
  ) => Promise<boolean>;
  /** Whether the next process of this host can publish a result that this one
   * leaves behind. */
  readonly outlives?: (held: Pick<Finished, "offer" | "grant">) => boolean;
}

/** What an order says of questions: the words of the Hub's offer, and none of
 * the host's own. */
export const questionsOf = ({ mayAsk, answers }: Offer) => ({
  ...(mayAsk ? { mayAsk } : {}),
  ...(answers ? { answers } : {}),
});

/** The execution fields of an order for one runner. */
export const orderExecution = (
  clock: { readonly now: () => number },
  { model, effort, minutes }: Runner,
  procedure: string,
): Order["payload"]["execution"] => ({
  workspaceRef: WORKSPACE,
  outputDir: OUTPUT,
  procedure,
  model,
  ...(effort ? { effort } : {}),
  deadlineAtMs: clock.now() + minutes * 60_000,
});

export function executionDetails(
  hub: HostHub,
  { procedure, model, effort }: Order["payload"]["execution"],
  exitCode: number | null,
  elapsedMs: number,
): Pick<Finished, "executionMeta"> {
  if (exitCode === null) return {};
  return {
    executionMeta: {
      procedure,
      model,
      ...(effort ? { effort } : {}),
      exitCode,
      durationMs: Math.min(86_400_000, Math.max(0, elapsedMs)),
      ...(hub.acceptsExecutionPlace() ? { place: "process" as const } : {}),
    },
  };
}

/** Keep a question, a result, a pickup's runner refusal, or a claimed issue's
 * refusal on disk before anything else is done. The slot still names the
 * process, which may still run. */
function keepAnswer(
  ports: Pick<FinishPorts, "asked" | "proposed">,
  slot: Slot,
  {
    offer,
    grant,
    description,
  }: Pick<Finished, "offer" | "grant"> & {
    readonly description: string | undefined;
  },
  answer: Answer,
  claim: HeldClaim | undefined,
  refused: Refused | undefined,
) {
  if (answer.kind === "asked") ports.asked?.({ offer, grant }, answer);
  if (answer.kind === "proposed")
    ports.proposed?.(
      { offer, grant },
      answer,
      description === undefined ? {} : { description },
    );
  if (
    !refused ||
    (!claim && !refused.account && !pickupRefusalRelease(refused))
  )
    return;
  const held = slot.read();
  if (held?.phase !== "launched") return;
  slot.write({
    ...held,
    ...(claim && { claim }),
    refused,
  });
}

/** Give recovery the same refusal as admission before ending the session. */
export function workerEnd(
  ports: Pick<HostPorts, "asked" | "disk" | "proposed">,
  runners: AttemptRunners,
) {
  return async (
    {
      offer,
      grant,
      description,
      slot,
      seat,
    }: Pick<Finished, "offer" | "grant"> & {
      description?: string | undefined;
      slot: Slot;
      seat: { runner(): Runner };
    },
    session: HarnessSession,
    answer: Answer,
    claim: HeldClaim | undefined,
  ) => {
    const runner = seat.runner();
    const saved =
      answer.kind === "refused"
        ? runners.savedRefusal(runner)(answer)
        : undefined;
    // The session ends also when the disk refuses these. What the attempt needs
    // of them is written again once nothing of the agent runs.
    ports.disk.once(grant, () =>
      keepAnswer(
        ports,
        slot,
        { offer, grant, description },
        answer,
        claim,
        saved,
      ),
    );
    ports.disk.once(grant, () => runners.learn(runner, answer, saved));
    const exitCode = await session.end();
    ports.disk.once(grant, () =>
      runners.ended(
        runner,
        grant.leaseId,
        answer.kind === "asked" || answer.kind === "proposed",
      ),
    );
    return exitCode;
  };
}

/** A pickup the runner could not start has no result for the publisher. */
export function pickupRefusalRelease({ code, toolUnavailable }: Refused) {
  if (toolUnavailable) return "runner-tool-unavailable";
  if (code === "budget-exhausted") return "runner-budget-exhausted";
  return undefined;
}

export const reportWorkerExit = (
  ledger: Pick<LaunchLedger, "exited">,
  { workId, attempt }: Grant,
  workerRunId: string,
  exitCode: number,
  exitedAtMs: number,
) =>
  ledger.exited(workId, attempt, {
    kind: "launch-exited",
    workerRunId,
    exitCode,
    zeroLiveProcesses: true,
    exitedAtMs,
  });

/** Settle an admitted launch that an account wait learned since its admission
 * stopped before its first order. The refusal stays in the slot for recovery,
 * the launch effect is reported exited and the lease gives the pickup back. */
export async function interruptedLaunch(
  ports: Pick<HostPorts, "asked" | "clock" | "disk" | "log">,
  runners: AttemptRunners,
  claimed: Pick<Finished, "offer" | "grant"> & {
    readonly slot: Slot;
    readonly seat: Pick<Seat, "runner" | "agentEnded">;
    /** What a pickup's claim wrote, so recovery can take it back after a
     * refusal that this process did not finish. */
    readonly claim?: HeldClaim | undefined;
  },
  session: HarnessSession,
  runId: string,
  ledger: Pick<LaunchLedger, "exited">,
  lease: KeptLease,
  undoClaim: UndoClaim | undefined,
  signal: AbortSignal,
): Promise<ReleaseReason | undefined> {
  const { offer, grant, slot, seat, claim } = claimed;
  const { workId, attempt } = grant;
  const held = slot.read();
  if (held?.phase === "launched")
    ports.disk.once(grant, () =>
      slot.write({
        ...held,
        ...(claim ? { claim } : {}),
        refused: {
          code: "budget-exhausted",
          reason: "The account is waiting for its next trial",
          runner: seat.runner().name,
        },
      }),
    );
  const exitCode = await workerEnd(ports, runners)(
    { offer, grant, slot, seat },
    session,
    { kind: "ended" },
    undefined,
  );
  seat.agentEnded();
  ports.log("ended", { workId, attempt, answer: "ended", exitCode });
  lease.workerEnded();
  const exitedAtMs = ports.clock.now();
  await ports.disk.until(grant, () =>
    reportWorkerExit(ledger, grant, runId, exitCode, exitedAtMs),
  );
  const undone = await undoClaim?.(signal, {
    holds: lease.holds,
    live: lease.live,
    afterLaunch: "refusal",
  });
  return undone ? endAfterUndo[undone] : "runner-budget-exhausted";
}

type Places = Pick<HostConfig, "attempts" | "unpublished">;

/** Where what an agent left outlives its attempt. */
export const unpublishedFiles = ({ unpublished }: Places, leaseId: string) =>
  join(unpublished, leaseId);

/** Move what the agent left out of the attempt's directory. */
function moveOutput(places: Places, leaseId: string) {
  mkdirSync(places.unpublished, { recursive: true, mode: 0o700 });
  renameSync(
    join(places.attempts, leaseId, OUTPUT),
    unpublishedFiles(places, leaseId),
  );
}

/** Do it for a process that ended before it could. Only once nothing of the
 * attempt still runs. */
export function moveLeftOutput(places: Places, leaseId: string) {
  if (
    !existsSync(unpublishedFiles(places, leaseId)) &&
    existsSync(join(places.attempts, leaseId, OUTPUT))
  )
    moveOutput(places, leaseId);
}

/** How the attempt ends when the host stops before its result is published. */
async function endAtShutdown(
  ports: Pick<HostPorts, "outlives">,
  {
    offer,
    grant,
    answer,
    signal,
  }: Pick<Finished, "offer" | "grant" | "answer" | "signal">,
  lease: KeptLease,
  undoClaim: UndoClaim | undefined,
): Promise<ReleaseReason | undefined> {
  // The next process of this host finds the refusal of a claimed issue in the
  // slot.
  const isKept = answer.kind === "refused" && undoClaim !== undefined;
  if (isKept || ports.outlives?.({ offer, grant })) return undefined;
  const undone = await undoClaim?.(signal, {
    holds: lease.holds,
    live: lease.live,
    afterLaunch: "shutdown",
  });
  return undone ? endAfterUndo[undone] : "host-shutdown";
}

/** Save the proposal before reporting the worker exit, then hand it to
 * publication. Each step may be made again, so one that the disk refuses waits
 * for it, while the lease is renewed and the workspace stays. Return the pickup
 * if the runner could not start. */
export async function finishExecution(
  ports: Pick<
    HostPorts,
    "config" | "disk" | "finish" | "outlives" | "proposed"
  >,
  result: Pick<
    Finished,
    | "offer"
    | "grant"
    | "answer"
    | "signal"
    | "executionMeta"
    | "description"
    | "proposed"
  >,
  lease: KeptLease,
  undoClaim: UndoClaim | undefined,
  reportExit?: () => Promise<void>,
): Promise<ReleaseReason | undefined> {
  const { offer, grant, answer, signal } = result;
  const { config, disk } = ports;
  const root = join(config.attempts, grant.leaseId);
  const files = unpublishedFiles(config, grant.leaseId);
  const saved = (step: () => Promise<unknown>) =>
    answer.kind === "proposed"
      ? whileSaved(answer.proposal, signal, step)
      : step();
  try {
    if (answer.kind === "proposed") {
      const isMoved = await disk.until(
        grant,
        () => {
          ports.proposed?.({ offer, grant }, answer, result);
          moveOutput(config, grant.leaseId);
        },
        signal,
      );
      if (!isMoved) disk.unmoved.add(grant.leaseId);
    }
  } finally {
    // Also of an attempt that is cancelled: until the Hub knows of the exit, it
    // takes the agent for running.
    if (reportExit) await disk.until(grant, () => saved(reportExit));
  }
  if (offer.target.targetKind === "pickup" && answer.kind === "refused") {
    // Without a worker the lease can run out here while the signal stays open.
    const undone = await undoClaim?.(signal, {
      holds: lease.holds,
      live: lease.live,
      afterLaunch: "refusal",
      refused: answer,
    });
    if (undone) return endAfterUndo[undone];
    const reason = pickupRefusalRelease(answer);
    if (reason) return reason;
  }
  const measured = measuredIn(root, grant);
  if (!signal.aborted)
    await disk.until(
      grant,
      (noted) =>
        saved(() =>
          ports.finish({
            ...result,
            measured,
            files,
            obstacle: lease.obstacle,
            recheck: lease.renewNow,
            leaseWake: lease.wakeSignal,
            noted,
          }),
        ),
      signal,
    );
  if (!signal.aborted) return "completed";
  if (signal.reason !== "host-shutdown") return "stopped";
  return await endAtShutdown(ports, result, lease, undoClaim);
}
