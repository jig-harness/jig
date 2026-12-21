// Scope: keeping one lease while its attempt runs. A worker goes on only while
// the hub says so: any other answer, or none for too long, stops it while the
// lease still covers the cleanup. Once the worker has ended, its proposal may
// wait for the hub as long as it takes.
import type { HostClock } from "@jig/protocol/hub-client";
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

/** What says nothing against a proposal, which no worker can harm any more. */
const PASSING: readonly Renewal["status"][] = [
  "lease-expired",
  "quarantine-active",
];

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

/** Ask until the hub answers or `signal` ends. */
export async function untilAnswered<T>(
  ask: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  for (;;)
    try {
      return await ask();
    } catch (error) {
      if (!mayAnswerLater(error) || signal.aborted) throw error;
      await pause(RETRY_MS, signal);
    }
}

interface Asked {
  readonly state: string;
  readonly code?: string;
}

/** Whether a change of the issue keeps an effect from starting, or one that the
 * Hub could not read in time. */
export const changedMeanwhile = ({ state, code }: Asked) =>
  state === "not-started" && (code === "stale-revision" || code === "hub-busy");

/** How long an effect waits for the Hub to read a change of its issue. */
const READ_WAIT_MS = 120_000;
const READ_RETRY_MS = 2_000;

/** Ask for an effect until the Hub has read what was announced of its issue.
 * That may be this attempt's own write, or a person's change that ends it: the
 * Hub decides once it has read it, so nothing is assumed here. */
export async function untilRead<Outcome extends Asked>(
  ask: () => Promise<Outcome>,
  signal: AbortSignal,
): Promise<Outcome> {
  const until = performance.now() + READ_WAIT_MS;
  for (;;) {
    const outcome = await ask();
    if (
      outcome.state !== "not-started" ||
      outcome.code !== "hub-busy" ||
      signal.aborted ||
      performance.now() >= until
    )
      return outcome;
    await pause(READ_RETRY_MS, signal);
  }
}

export function keepLease(
  hub: Pick<HostHub, "renew">,
  clock: HostClock,
  grant: Grant,
  stop: (reason: CancelReason) => void,
  recovering = false,
) {
  const over = new AbortController();
  let unblocked = new AbortController();
  let wake = new AbortController();
  let cutoff: ReturnType<typeof setTimeout> | undefined;
  let hasWorker = !recovering;
  let confirmed = !recovering;
  let isHeld = false;
  let { endsAtMs } = grant;
  let retryMs = RETRY_MS;

  const obstacle = (): "hold" | "hub" | undefined =>
    isHeld ? "hold" : !confirmed || clock.now() >= endsAtMs ? "hub" : undefined;

  /** End the worker in time for its cleanup, also while the hub is asked. */
  function runsUntil(atMs: number) {
    endsAtMs = atMs;
    clearTimeout(cutoff);
    if (!hasWorker) return;
    cutoff = setTimeout(
      () => {
        over.abort();
        stop("lease-expired");
      },
      Math.max(0, endsAtMs - MARGIN_MS - clock.now()),
    );
  }

  /** A longer pause after each failure, up to that between two renewals. */
  function later(): number {
    const waitMs = retryMs;
    retryMs = Math.min(retryMs * 2, RENEW_MS);
    return waitMs;
  }

  /** How long until the next renewal, or undefined when the work must stop. */
  async function renew(): Promise<number | undefined> {
    let renewal: Renewal;
    try {
      renewal = await hub.renew(grant);
    } catch (error) {
      if (mayAnswerLater(error)) return later();
      stop("lease-lost");
      return undefined;
    }
    if (over.signal.aborted) return undefined;
    const wasObstructed = obstacle();
    const { status, stopReason } = renewal;
    isHeld = status === "work-stopped" && stopReason === "hold";
    if (status !== "renewed" && !isHeld) {
      if (
        !hasWorker &&
        PASSING.includes(status) &&
        (!recovering || status !== "lease-expired")
      )
        return later();
      stop(CANCELS[status]);
      return undefined;
    }
    confirmed = true;
    retryMs = RETRY_MS;
    runsUntil(renewal.endsAtMs);
    if (wasObstructed && !obstacle()) {
      const wasWaiting = unblocked;
      unblocked = new AbortController();
      wasWaiting.abort();
    }
    return RENEW_MS;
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
    /** Aborts when a lease state change unblocks a waiting publication. */
    wakeSignal: () => unblocked.signal,
    /** The worker has ended. Only the hub's word ends the attempt from now. */
    workerEnded() {
      hasWorker = false;
      clearTimeout(cutoff);
    },
    /** Why the attempt may not act now, although it is not over. */
    obstacle,
    async [Symbol.asyncDispose]() {
      over.abort();
      unblocked.abort();
      clearTimeout(cutoff);
      await ended;
    },
  };
}

export type KeptLease = ReturnType<typeof keepLease>;
