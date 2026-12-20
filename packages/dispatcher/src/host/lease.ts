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
  let cutoff: ReturnType<typeof setTimeout> | undefined;

  /** End the work in time for its cleanup, also while the hub is being asked. */
  function runsUntil(endsAtMs: number) {
    clearTimeout(cutoff);
    cutoff = setTimeout(
      () => {
        over.abort();
        stop("lease-expired");
      },
      Math.max(0, endsAtMs - MARGIN_MS - clock.now()),
    );
  }

  /** How long until the next renewal, or undefined when the work must stop. */
  async function renew(): Promise<number | undefined> {
    try {
      const renewal = await hub.renew(grant);
      if (over.signal.aborted) return undefined;
      if (renewal.status !== "renewed") {
        stop(CANCELS[renewal.status]);
        return undefined;
      }
      runsUntil(renewal.endsAtMs);
      return RENEW_MS;
    } catch (error) {
      if (mayAnswerLater(error)) return RETRY_MS;
      stop("lease-lost");
      return undefined;
    }
  }

  async function keep() {
    let waitMs: number | undefined = RENEW_MS;
    while (waitMs !== undefined) {
      await pause(waitMs, AbortSignal.any([over.signal, wake.signal]));
      if (over.signal.aborted) return;
      // Replaced before the hub is asked: its answer may be older than a wish
      // that comes meanwhile.
      wake = new AbortController();
      waitMs = await renew();
    }
  }

  runsUntil(grant.endsAtMs);
  const ended = keep();
  return {
    /** Ask the hub now whether the work may go on. */
    renewNow: () => wake.abort(),
    async [Symbol.asyncDispose]() {
      over.abort();
      clearTimeout(cutoff);
      await ended;
    },
  };
}
