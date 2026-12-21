// Scope: the outcome and remaining lease an execution hands to its publisher.
import type { WorkResultRequest } from "@jig/protocol/contract";
import type { Answer, Order } from "./harness.ts";
import type { Grant, HostHub } from "./hub.ts";
import type { KeptLease } from "./lease.ts";
import type { Offer } from "./slot.ts";
import type { Measured } from "./usage.ts";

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
