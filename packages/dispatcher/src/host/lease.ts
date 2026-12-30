// Scope: keeping one lease while its attempt runs. A worker goes on only while
// the hub says so: any other answer, or none for too long, stops it while the
// lease still covers the cleanup. Once the worker has ended, its proposal may
// wait for the hub as long as it takes.
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import type { HostClock } from "@jig/protocol/hub-client";
import { IssueIneligible } from "./issue.ts";
import { type CancelReason, CLEANUP_MS } from "./harness.ts";
import {
  type Grant,
  type HostHub,
  isDisowned,
  mayAnswerLater,
  refusesWork,
  type Renewal,
  signatureRetries,
} from "./hub.ts";
import { ProgramFailed } from "./process.ts";

const RENEW_MS = 60_000;
const RETRY_MS = 5_000;
/** Time for the evidence read, even when the Hub keeps renewing the lease. */
const HUB_READ_MS = 180_000;
/** The longest a timer can wait. */
const UNTIL_WOKEN_MS = 2 ** 31 - 1;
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
  const signatures = signatureRetries();
  for (;;)
    try {
      return await ask();
    } catch (error) {
      if (
        signal.aborted ||
        (!mayAnswerLater(error) && !signatures.allows(error))
      )
        throw error;
      await pause(RETRY_MS, signal);
    }
}

/** How a cancelled lease ends that has started nothing. */
const endOfUnstarted = (reason: unknown) =>
  reason === "host-shutdown"
    ? "host-shutdown"
    : reason === "work-stopped"
      ? "stopped"
      : "lease-lapsed";

/** The Hub gave no answer for the evidence in time. */
export class HubReadTimeout extends ProgramFailed {}

export class HubReadCancelled extends ProgramFailed {
  readonly releaseReason: ReturnType<typeof endOfUnstarted>;

  constructor(
    reason: unknown,
    message = "The attempt ended before the Hub evidence arrived",
  ) {
    super(message);
    this.releaseReason = endOfUnstarted(reason);
  }
}

/** Call `lapsed` as soon as `lease` lapses, until disposed. */
export function onLapse(lease: AbortSignal, lapsed: () => void): Disposable {
  const ended = () => {
    if (endOfUnstarted(lease.reason) === "lease-lapsed") lapsed();
  };
  lease.addEventListener("abort", ended, { once: true });
  return {
    [Symbol.dispose]: () => lease.removeEventListener("abort", ended),
  };
}

/** Read the evidence for launch again with a fresh request deadline while the
 * Hub may still answer, bounded by both the evidence read's own deadline and
 * the attempt's lease cutoff. */
export async function untilHubRead<T>(
  read: (signal: AbortSignal) => Promise<T>,
  lease: AbortSignal,
  deadline = AbortSignal.timeout(HUB_READ_MS),
): Promise<T> {
  const signal = AbortSignal.any([lease, deadline]);
  const signatures = signatureRetries();
  while (!signal.aborted) {
    try {
      const evidence = await read(signal);
      if (!signal.aborted) return evidence;
    } catch (error) {
      if (
        signal.aborted &&
        (error instanceof ProgramFailed || refusesWork(error))
      )
        break;
      if (!mayAnswerLater(error) && !signatures.allows(error)) throw error;
      await pause(RETRY_MS, signal);
    }
  }
  if (lease.aborted) throw new HubReadCancelled(lease.reason);
  throw new HubReadTimeout("The Hub evidence read timed out");
}

/** How often a report that nothing waits for may fail in the hub itself. */
const MOST_FAILURES = 3;

/** `ask`, which a hub that fails on it every time refuses in the end, so that
 * it holds no slot. A hub that cannot be reached is still waited for. */
export function fewTimes(ask: () => Promise<unknown>): () => Promise<unknown> {
  let failures = 0;
  return async () => {
    try {
      return await ask();
    } catch (error) {
      if (!(error instanceof HubRefusal) || error.code !== "internal-defect")
        throw error;
      failures += 1;
      if (failures < MOST_FAILURES) throw error;
      throw new HubRefusal("usage-not-taken", error.message);
    }
  };
}

/** Ask until the hub answers, and say whether it agreed. A refusal is told to
 * `refused`; a fenced process leaves the lease to the one that comes after it. */
export async function untilSettled(
  ask: () => Promise<unknown>,
  signal: AbortSignal,
  refused: (code: string) => void,
): Promise<boolean> {
  try {
    await untilAnswered(ask, signal);
    return true;
  } catch (error) {
    if (
      !(error instanceof HubRefusal) ||
      mayAnswerLater(error) ||
      isDisowned(error) ||
      error.code === "signature-expired"
    )
      throw error;
    refused(error.code);
    return false;
  }
}

interface Asked {
  readonly state: string;
  readonly code?: string;
}

/** What keeps an effect from starting without speaking against the work itself:
 * its issue changed, the Hub did not read a change in time, or it was away. */
const NOT_NOW = new Set([
  "stale-revision",
  "hub-busy",
  "hub-unreachable",
  "unverified-reply",
  "deadline-passed",
  "recovery-paused",
  "quarantine-active",
  // The ledger's words for a try whose answer never came.
  "reserving",
  "reserved",
  "consuming",
  "never-reserved",
  "never-consumed",
  "never-handed-over",
]);

/** Whether the same work may be offered and started later. */
export const mayStartLater = ({ state, code }: Asked) =>
  state === "not-started" && NOT_NOW.has(code ?? "");

/** An unanswered reservation can be looked up again before the lease ends. */
const RESERVATION_PENDING = new Set([
  "reserving",
  "never-reserved",
  "never-consumed",
]);

export class ReservationWaitEnded extends IssueIneligible {}

/** How long an effect waits for the Hub to read a change of its issue. */
const READ_WAIT_MS = 120_000;
const READ_RETRY_MS = 2_000;
const LONGEST_READ_RETRY_MS = 10_000;

function retryCode(
  { state, code }: Asked,
  readUntil: number,
  pickup: boolean,
): string | undefined {
  if (state !== "not-started" || !code) return undefined;
  if (code === "hub-busy" && performance.now() < readUntil) return code;
  return pickup && RESERVATION_PENDING.has(code) ? code : undefined;
}

function endReservationWait({ state, code = "" }: Asked, signal: AbortSignal) {
  if (
    signal.reason === "lease-expired" &&
    state === "not-started" &&
    (RESERVATION_PENDING.has(code) ||
      code === "reserved" ||
      code === "deadline-passed")
  )
    throw new ReservationWaitEnded(`The launch was not admitted: ${code}`);
}

/** Ask again while the Hub reads a change of the issue. `again` refreshes
 * the issue for that retry. An unanswered pickup reservation can also be
 * retried within the lease, using the claim and issue already read. */
export async function untilRead<Outcome extends Asked>(
  ask: () => Promise<Outcome>,
  signal: AbortSignal,
  again?: () => Promise<void>,
  retryReservation?: (code: string) => void,
): Promise<Outcome> {
  const readUntil = performance.now() + READ_WAIT_MS;
  for (
    let waitMs = READ_RETRY_MS;
    ;
    waitMs = Math.min(waitMs * 2, LONGEST_READ_RETRY_MS)
  ) {
    const outcome = await ask();
    const code = retryCode(outcome, readUntil, retryReservation !== undefined);
    if (code) await pause(waitMs, signal);
    if (signal.aborted && retryReservation) endReservationWait(outcome, signal);
    if (signal.aborted || !code) return outcome;
    retryReservation?.(code);
    if (code === "hub-busy") await again?.();
  }
}

/** `recovering` keeps the lease of an earlier process, whose worker has ended.
 * The Hub is first asked when `renewNow` says that it holds the result. */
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
  const signatures = signatureRetries();

  const live = (needsMs = 0) => confirmed && clock.now() + needsMs < endsAtMs;
  const obstacle = (): "hold" | "hub" | undefined =>
    isHeld ? "hold" : !live() ? "hub" : undefined;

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

  function refused(status: Exclude<Renewal["status"], "renewed">) {
    if (
      !hasWorker &&
      PASSING.includes(status) &&
      (!recovering || status !== "lease-expired")
    )
      return later();
    if (status === "lease-expired") confirmed = false;
    stop(CANCELS[status]);
    return undefined;
  }

  /** How long until the next renewal, or undefined when the work must stop. */
  async function renew(): Promise<number | undefined> {
    let renewal: Renewal;
    try {
      renewal = await hub.renew(grant);
    } catch (error) {
      if (mayAnswerLater(error) || signatures.allows(error)) return later();
      stop("lease-lost");
      return undefined;
    }
    signatures.reset();
    if (over.signal.aborted) return undefined;
    const wasObstructed = obstacle();
    const { status, stopReason } = renewal;
    isHeld = status === "work-stopped" && stopReason === "hold";
    if (status !== "renewed" && !isHeld) return refused(status);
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
    let waitMs: number | undefined = recovering ? UNTIL_WOKEN_MS : RENEW_MS;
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
    /** The worker has ended. From now its lease runs out without stopping the
     * attempt, and the hub's lease-expired and quarantine answers let it wait,
     * so this is said before the hub is told, which may wait while it is away. */
    workerEnded() {
      hasWorker = false;
      clearTimeout(cutoff);
    },
    /** Why the attempt may not act now, although it is not over. */
    obstacle,
    /** Whether the lease still has time left, even while the work is held. */
    live,
    async [Symbol.asyncDispose]() {
      over.abort();
      unblocked.abort();
      clearTimeout(cutoff);
      await ended;
    },
  };
}

export type KeptLease = ReturnType<typeof keepLease>;
