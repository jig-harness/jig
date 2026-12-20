// Scope: keeping one lease while its attempt runs. Work goes on only while the
// hub says so: any other answer, or none for too long, stops it while the
// lease still covers the cleanup.
import type { HostClock } from "../enrollment/hub-client.ts";
import { type CancelReason, CLEANUP_MS } from "./harness.ts";
import {
  type Grant,
  type HostHub,
  mayAnswerLater,
  type Renewal,
} from "./hub.ts";

const RENEW_MS = 60_000;
const RETRY_MS = 5_000;
/** The end of a harness that has to be killed still fits in this. */
const MARGIN_MS = CLEANUP_MS + 15_000;

const CANCELS: Record<Exclude<Renewal["status"], "renewed">, CancelReason> = {
  "lease-lost": "lease-lost",
  "lease-expired": "lease-expired",
  "work-stopped": "work-stopped",
  "grant-stale": "grant-stale",
  "incarnation-fenced": "lease-lost",
  "attempt-closed": "lease-lost",
  "quarantine-active": "quarantine-active",
};

/** Resolves after `ms`, or as soon as `signal` ends. */
export async function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = () => resolve();
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
  await promise;
  clearTimeout(timer);
  signal.removeEventListener("abort", done);
}

export function keepLease(
  hub: Pick<HostHub, "renew">,
  clock: HostClock,
  grant: Grant,
  stop: (reason: CancelReason) => void,
) {
  const over = new AbortController();
  let wake = new AbortController();
  let { endsAtMs } = grant;

  /** How long until the next renewal, or undefined when the work must stop. */
  async function renew(): Promise<number | undefined> {
    try {
      const renewal = await hub.renew(grant);
      if (renewal.status !== "renewed") {
        stop(CANCELS[renewal.status]);
        return undefined;
      }
      endsAtMs = renewal.endsAtMs;
      return RENEW_MS;
    } catch (error) {
      if (mayAnswerLater(error)) return RETRY_MS;
      stop("lease-lost");
      return undefined;
    }
  }

  async function keep() {
    let waitMs: number | undefined = RENEW_MS;
    while (waitMs !== undefined && !over.signal.aborted) {
      const leftMs = endsAtMs - MARGIN_MS - clock.now();
      if (leftMs <= 0) return stop("lease-expired");
      wake = new AbortController();
      await pause(
        Math.min(waitMs, leftMs),
        AbortSignal.any([over.signal, wake.signal]),
      );
      if (!over.signal.aborted && clock.now() < endsAtMs - MARGIN_MS)
        waitMs = await renew();
    }
  }

  const ended = keep();
  return {
    /** Ask the hub now whether the work may go on. */
    renewNow: () => wake.abort(),
    async [Symbol.asyncDispose]() {
      over.abort();
      await ended;
    },
  };
}
