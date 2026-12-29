import { isRecord } from "../../shared/guards.ts";
import { outboundOf } from "../../shared/outbound/failure.ts";
import {
  failed,
  ok,
  type Failure,
  type Outcome,
} from "../../shared/outcome.ts";
import type { UnitContext } from "./unit.ts";
import type { WorldJobPorts } from "./world-refresh.ts";

const RESOURCE_FAILURES = new Set([
  "not-found",
  "unauthorized",
  "invalid",
  "unreachable",
  "server-fault",
  "too-costly",
]);
const RETRY_DELAY_MS = 5_000;
const MAX_RETRIES = 2;

export type Retry = { readonly at: number; readonly attempts: number };
export type ReadResult =
  | { readonly kind: "done" | "busy" | "missed" }
  | { readonly kind: "retry"; readonly retry: Retry };

/** Report a target that cannot be confirmed while the other targets proceed. */
export function targetUnavailable(
  ports: WorldJobPorts,
  context: UnitContext,
  target: string,
  code: string,
): boolean {
  if (!RESOURCE_FAILURES.has(code)) return false;
  noteUnreadable(ports, context, target, code);
  return true;
}

/** Report a target whose read could not confirm it. */
export function noteUnreadable(
  ports: WorldJobPorts,
  context: UnitContext,
  target: string,
  code: string,
): void {
  ports.observability.event(context, {
    name: "hub.world.target-unreadable",
    at: ports.clock.now(),
    code,
    fields: { target },
  });
}

/** Report a store too locked to answer, which the sweep waits out. */
export function noteContended(
  ports: WorldJobPorts,
  context: UnitContext,
  target: string,
  failure: Failure,
): void {
  ports.observability.event(context, {
    name: "hub.world.sweep-contended",
    at: ports.clock.now(),
    code: failure.code,
    fields: { target, reason: failure.reason },
  });
}

export function failedToReleaseRead(failure: Failure): boolean {
  return isRecord(failure.cause) && isRecord(failure.cause.release);
}

/** A read in one batch that failed, and the target it was reading. */
export type FailedRead = {
  readonly target: string;
  readonly failure: Failure;
};

/**
 * Report every target that failed in one batch of reads. The batch's answer is
 * one failure, so the others are named in its reason rather than dropped
 * behind target order. A read that could not release its lease leaves the
 * target leased when it returns, which no other report carries, so that
 * failure is the one reported whenever the batch holds one.
 */
export function batchReadFailure(
  failures: readonly FailedRead[],
): Failure | null {
  const reported =
    failures.find(({ failure }) => failedToReleaseRead(failure)) ?? failures[0];
  if (reported === undefined) return null;
  const others = failures
    .filter((entry) => entry !== reported)
    .map(
      ({ target, failure }) => `${target} (${failure.code}: ${failure.reason})`,
    );
  if (others.length === 0) return reported.failure;
  return failed(
    reported.failure.code,
    `${reported.failure.reason}; the batch also failed on ${others.join("; ")}`,
    reported.failure.cause,
  ).failure;
}

/** Translate a transient refusal into a scheduled retry within this walk. */
export function sweepReadResult(
  ports: WorldJobPorts,
  context: UnitContext,
  label: string,
  read: Outcome<boolean>,
  before: number,
  previous: Retry | null,
): Outcome<ReadResult> {
  if (read.ok) return ok({ kind: read.value ? "done" : "busy" });
  if (failedToReleaseRead(read.failure)) return read;
  const { code } = read.failure;
  // A locked store is contention: the target waits as a leased one does.
  if (code === "busy") {
    noteContended(ports, context, label, read.failure);
    return ok({ kind: "busy" });
  }
  if (code !== "rate-limited" && code !== "deadline-passed")
    return targetUnavailable(ports, context, label, code)
      ? ok({ kind: "missed" })
      : read;

  const now = ports.clock.now();
  const upstream = outboundOf(read.failure);
  const at = Math.max(
    now + RETRY_DELAY_MS,
    upstream?.until ?? 0,
    now + (upstream?.retryAfterMs ?? 0),
  );
  const attempts = (previous?.attempts ?? 0) + 1;
  noteUnreadable(ports, context, label, code);
  return attempts <= MAX_RETRIES && at < before
    ? ok({ kind: "retry", retry: { at, attempts } })
    : ok({ kind: "missed" });
}
