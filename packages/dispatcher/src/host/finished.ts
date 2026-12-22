// Scope: the outcome and remaining lease an execution hands to its publisher.
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { WorkResultRequest } from "@jig/protocol/contract";
import type { HostPorts } from "./attempt.ts";
import type { Answer, Order } from "./harness.ts";
import type { Grant, HostHub, ReleaseReason } from "./hub.ts";
import type { KeptLease } from "./lease.ts";
import type { ClaimRecord, Refusal } from "./linear-claim.ts";
import type { Offer, Refused, Slot } from "./slot.ts";
import { type Measured, measuredIn } from "./usage.ts";
import { OUTPUT } from "./workspace.ts";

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

/** Take a claim back, and tell the issue of a refusal. False when the issue was
 * not told and another try could still do it. */
export type UndoClaim = (
  ended: AbortSignal,
  refusal?: Refusal,
) => Promise<boolean>;

/** Keep a question, or the refusal of a claimed issue, on disk before anything
 * else is done. The slot goes on naming the process, which may still run. */
export function keepAnswer(
  ports: Pick<FinishPorts, "asked">,
  slot: Slot,
  { offer, grant }: Pick<Finished, "offer" | "grant">,
  answer: Answer,
  claim: ClaimRecord | undefined,
) {
  if (answer.kind === "asked") ports.asked?.({ offer, grant }, answer);
  const held = slot.read();
  if (answer.kind !== "refused" || !claim || held?.phase !== "launched") return;
  const { code, reason } = answer;
  slot.write({ ...held, claim, refused: { code, reason } });
}

/** Whether the work was refused because the runner had no budget left. */
export const isBudgetRefusal = ({ code }: Refused) =>
  code === "budget-exhausted";

/** A refusal as the claim's undo takes it. The issue is not told of a runner's
 * budget, which says nothing about its work. */
export const refusalOf = (
  refused: Refused,
  holds: Refusal["holds"],
): Refusal => ({
  holds,
  ...(isBudgetRefusal(refused)
    ? {}
    : {
        reason: refused.reason
          ? `${refused.code}: ${refused.reason}`
          : refused.code,
      }),
});

/** Hand the answer to publication, or release a pickup whose account refused it. */
export async function finishExecution(
  ports: Pick<HostPorts, "config" | "finish" | "outlives">,
  result: Pick<
    Finished,
    "offer" | "grant" | "answer" | "signal" | "executionMeta"
  >,
  lease: KeptLease,
  undoClaim: UndoClaim | undefined,
): Promise<ReleaseReason | undefined> {
  const { offer, grant, answer, signal } = result;
  const { config } = ports;
  if (offer.target.targetKind === "pickup" && answer.kind === "refused") {
    // Without a worker the lease can run out here while the signal stays open.
    const holds = () => lease.obstacle() !== "hub";
    const isSettled = await undoClaim?.(signal, refusalOf(answer, holds));
    if (isBudgetRefusal(answer)) return "runner-budget-exhausted";
    // The next process of this host finds the refusal in the slot.
    if (isSettled === false && signal.reason === "host-shutdown")
      return undefined;
  }
  const root = join(config.attempts, grant.leaseId);
  const measured = measuredIn(root, grant);
  const files = join(config.unpublished, grant.leaseId);
  // Keep a proposal where it can outlive the attempt's directory.
  if (answer.kind === "proposed") {
    mkdirSync(config.unpublished, { recursive: true, mode: 0o700 });
    renameSync(join(root, OUTPUT), files);
  }
  if (!signal.aborted)
    await ports.finish({
      ...result,
      measured,
      files,
      obstacle: lease.obstacle,
      recheck: lease.renewNow,
      leaseWake: lease.wakeSignal,
    });
  if (!signal.aborted) return "completed";
  if (signal.reason !== "host-shutdown") return "stopped";
  return ports.outlives?.({ offer, grant }) ? undefined : "host-shutdown";
}
