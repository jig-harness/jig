// Scope: the outcome and remaining lease an execution hands to its publisher.
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { WorkResultRequest } from "@jig/protocol/contract";
import type { HostPorts } from "./attempt.ts";
import type { Answer, Order } from "./harness.ts";
import type { Grant, HostHub, ReleaseReason } from "./hub.ts";
import type { KeptLease } from "./lease.ts";
import type { Offer } from "./slot.ts";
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

/** Hand the answer to publication, or release a pickup whose account refused it. */
export async function finishExecution(
  ports: Pick<HostPorts, "config" | "finish" | "outlives">,
  result: Pick<
    Finished,
    "offer" | "grant" | "answer" | "signal" | "executionMeta"
  >,
  lease: KeptLease,
  undoClaim:
    | ((signal: AbortSignal, why?: unknown) => Promise<void>)
    | undefined,
): Promise<ReleaseReason | undefined> {
  const { offer, grant, answer, signal } = result;
  const { config } = ports;
  const refused =
    offer.target.targetKind === "pickup" && answer.kind === "refused";
  if (refused && answer.code === "budget-exhausted") {
    await undoClaim?.(signal, { afterWorker: true });
    return "runner-budget-exhausted";
  }
  if (refused) {
    const why = answer.reason
      ? `${answer.code}: ${answer.reason}`
      : answer.code;
    await undoClaim?.(signal, { afterWorker: true, reason: why });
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
