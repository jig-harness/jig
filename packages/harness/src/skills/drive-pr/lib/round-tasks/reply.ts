/**
 * The result a round task returns, and the refusal reply it builds when it
 * declines an order (`worker.refused`, worker exit 1).
 */
import { createHash } from "node:crypto";
import {
  type RefusalCode,
  type RoundOrder,
  type RoundReply,
  WORKER_EXIT,
} from "./orders.ts";

export interface RoundTaskResult {
  exit: number;
  reply: RoundReply | null;
  /** Why no reply was written, for an exit with none. */
  error?: string;
}

/** A reply id derived from the order's, so the same order always gets the same reply id. */
export function replyId(orderId: string): string {
  return `r-${createHash("sha256").update(orderId).digest("hex").slice(0, 32)}`;
}

/** Decline `order` with `code`: a `worker.refused` reply, worker exit 1. */
export function refuse(
  order: RoundOrder,
  code: RefusalCode,
  reason: string,
): RoundTaskResult {
  return {
    exit: WORKER_EXIT.refused,
    reply: {
      kind: "worker.refused",
      v: 1,
      id: replyId(order.id),
      replyTo: order.id,
      payload: {
        workId: order.payload.workId,
        attempt: order.payload.attempt,
        code,
        reason: reason.slice(0, 512),
      },
    },
  };
}
