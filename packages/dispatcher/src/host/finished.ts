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
  undoClaim: ((signal: AbortSignal) => Promise<void>) | undefined,
): Promise<ReleaseReason | undefined> {
  const { offer, grant, answer, signal } = result;
  const { config } = ports;
  if (
    offer.target.targetKind === "pickup" &&
    answer.kind === "refused" &&
    answer.code === "budget-exhausted"
  ) {
    await undoClaim?.(signal);
    return "runner-budget-exhausted";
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
