// Scope: the host's loop. It first settles what an earlier process left, then
// follows the feed and takes offers while a slot is free. The feed is followed
// while attempts run, because that is how a stop arrives at once.
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { type HostPorts, hostAttempts, type Taken } from "./attempt.ts";
import { CLEANUP_MS } from "./harness.ts";
import { isDisowned, mayAnswerLater } from "./hub.ts";
import { pause } from "./lease.ts";
import { endLeftover } from "./process.ts";
import { openSeats } from "./seats.ts";
import type { Held, Offer } from "./slot.ts";

const RETRY_MS = 5_000;
const RECOVER_MS = 60_000;

type Feed = Awaited<ReturnType<HostPorts["hub"]["feed"]>>;

export interface LoopPorts extends HostPorts {
  /** Become the host's one process: the hub fences every earlier one. */
  readonly takeOver: () => Promise<unknown>;
}

/** How the lease of an attempt ends that an earlier process held. */
const reasonOf = (held: Exclude<Held, { phase: "claiming" }>) => {
  if (held.phase === "ending") return held.reason;
  return held.phase === "granted" ? "refused-before-launch" : "host-shutdown";
};

/** Follow the hub until `shutdown`, or until the hub takes another process
 * for this host, which returns false. */
export async function runHost(
  ports: LoopPorts,
  shutdown: AbortSignal,
): Promise<boolean> {
  const { hub, slots, clock, log, config } = ports;
  const stopped = new AbortController();
  const ending = AbortSignal.any([shutdown, stopped.signal]);
  /** Ends the held poll when more can be taken. */
  let poll = new AbortController();
  const seats = openSeats(config, () => poll.abort());
  const attempts = hostAttempts(ports, seats, ending);

  async function patiently(ask: () => Promise<unknown>) {
    for (;;)
      try {
        await ask();
        return;
      } catch (error) {
        if (!mayAnswerLater(error) || ending.aborted) throw error;
        log("hub-unavailable", { reason: String(error) });
        await pause(RETRY_MS, ending);
      }
  }

  /** End the attempts an earlier process held. None is ever continued. */
  async function recover() {
    const left = slots.held();
    // Only the process that claimed can learn what a lost answer said, so ask
    // before this one takes its place.
    for (const slot of left) {
      const found = slot.read();
      if (found?.phase === "claiming")
        await attempts.askClaim(slot, found.offer, found.claim);
    }
    await patiently(ports.takeOver);
    await Promise.all(
      left.map(async (slot) => {
        const held = slot.read();
        if (held?.phase === "launched" && held.process)
          await endLeftover(held.process, CLEANUP_MS, clock);
      }),
    );
    await ports.ledger?.recover();
    for (const slot of left) {
      const held = slot.read();
      if (!held || held.phase === "claiming") continue;
      const { workId, attempt } = held.grant;
      log("recovered", { workId, attempt, phase: held.phase });
      await attempts.release(slot, held.offer, held.grant, reasonOf(held));
    }
  }

  const open = new Set<Taken>();
  let taking: Promise<void> | undefined;
  let failure: { readonly error: unknown } | undefined;
  const considered = new Set<string>();
  /** Offers passed while nothing could be taken. They may still be open. */
  let hasMissed = false;
  const canTake = () => !taking && seats.hasRoom() && !config.isPaused();

  /** What this host cannot account for ends every attempt of it. */
  function fail(error: unknown) {
    failure ??= { error };
    stopped.abort();
  }

  async function keepTrack(taken: Taken) {
    open.add(taken);
    try {
      await taken.ended;
    } catch (error) {
      fail(error);
    } finally {
      open.delete(taken);
    }
  }

  async function takeFrom(offers: readonly Offer[]) {
    let isRefusedForNow = false;
    try {
      for (const offer of offers) {
        if (ending.aborted) break;
        if (!seats.hasRoom() || config.isPaused()) {
          hasMissed = true;
          break;
        }
        considered.add(offer.offerId);
        const taken = await attempts.take(offer);
        if (typeof taken === "object") void keepTrack(taken);
        if (taken !== "refused-for-now") continue;
        considered.delete(offer.offerId);
        isRefusedForNow = true;
      }
      if (isRefusedForNow) {
        hasMissed = true;
        // The feed leaves out an offer that cannot be claimed yet. Should it
        // serve one all the same, the pause keeps the claims apart.
        await pause(RETRY_MS, ending);
      }
    } catch (error) {
      fail(error);
    } finally {
      taking = undefined;
      poll.abort();
    }
  }

  function receive(events: Feed["events"]) {
    for (const event of events)
      if (event.kind === "work.publication.approved")
        ports.publicationApproved?.(event);
    if (events.some(({ kind }) => kind !== "work.offered"))
      for (const { renewNow } of open) renewNow();
    const fresh = events.flatMap((event) =>
      event.kind === "work.offered" && !considered.has(event.payload.offerId)
        ? [event.payload]
        : [],
    );
    if (fresh.length === 0) return;
    if (canTake()) taking = takeFrom(fresh);
    else hasMissed = true;
  }

  let nextRecovery = clock.now() + RECOVER_MS;
  let recovering: Promise<void> | undefined;
  /** Look for the end of every open effect now and then. The feed goes on
   * meanwhile, because a destination may take long to answer. */
  function recoverNowAndThen() {
    const { ledger } = ports;
    if (!ledger || recovering || clock.now() < nextRecovery) return;
    recovering = ledger
      .recover()
      .then(() => undefined, fail)
      .finally(() => {
        nextRecovery = clock.now() + RECOVER_MS;
        recovering = undefined;
      });
  }

  async function follow() {
    let cursor: string | null = null;
    while (!ending.aborted) {
      recoverNowAndThen();
      if (hasMissed && canTake()) {
        hasMissed = false;
        cursor = null;
      }
      poll = new AbortController();
      const signal = AbortSignal.any([ending, poll.signal]);
      try {
        const batch = await hub.feed(cursor, signal);
        ({ cursor } = batch);
        receive(batch.events);
      } catch (error) {
        if (signal.aborted) continue;
        if (error instanceof HubRefusal && error.code === "invalid-cursor")
          cursor = null;
        else if (!mayAnswerLater(error)) throw error;
        log("feed-failed", { reason: String(error) });
        await pause(RETRY_MS, signal);
      }
    }
  }

  try {
    await recover();
    log("following", { paused: config.isPaused(), limit: config.limit });
    await follow();
  } catch (error) {
    if (ending.aborted && mayAnswerLater(error)) return true;
    failure ??= { error };
  } finally {
    stopped.abort();
    await taking;
    await Promise.allSettled([...open].map(({ ended }) => ended));
    await recovering;
  }
  if (!failure) return true;
  if (isDisowned(failure.error)) {
    log("disowned", { reason: String(failure.error) });
    return false;
  }
  throw failure.error;
}
