// Scope: the stand-in dispatcher's one pure handler: what to do with a work
// order. The obligation `dispatcher.route-work-order` in boundaries.json maps
// it to the replay in replay/, so moving or deleting this file without
// updating the map fails the package check.
import type { WorkOrder } from "@jig/protocol";

const MAX_ATTEMPTS = 3;

export interface Routing {
  action: "claim" | "hold" | "reject";
  reason: string;
}

/** Claim a fresh order, hold one retried too often, reject one with no task. */
export function routeWorkOrder(order: WorkOrder): Routing {
  if (order.task === "") return { action: "reject", reason: "no task" };
  if (order.attempt > MAX_ATTEMPTS)
    return { action: "hold", reason: "too many attempts" };
  return { action: "claim", reason: "ready" };
}
