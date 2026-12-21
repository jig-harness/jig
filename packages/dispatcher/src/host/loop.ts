import { SettingsProblem } from "../publisher/settings.ts";
// Scope: the host's loop. It first settles what an earlier process left, then
// follows the feed and carries out one offer at a time. The feed is followed
// while an attempt runs, because that is how a stop arrives at once.
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { type HostPorts, hostAttempts } from "./attempt.ts";
import { type CancelReason, CLEANUP_MS } from "./harness.ts";
import { isDisowned, mayAnswerLater, type ReleaseReason } from "./hub.ts";
import { keepLease, pause } from "./lease.ts";
import { endLeftover } from "./process.ts";
import type { ResumePublication } from "./publication.ts";
import type { Held, Offer } from "./slot.ts";

const RETRY_MS = 5_000;
const RECOVER_MS = 60_000;

type Feed = Awaited<ReturnType<HostPorts["hub"]["feed"]>>;

export interface LoopPorts extends HostPorts {
  /** Become the host's one process: the hub fences every earlier one. */
  readonly takeOver: () => Promise<unknown>;
  readonly resume?: ResumePublication;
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
  const { hub, slot, clock, log, config } = ports;
  const stopped = new AbortController();
  const ending = AbortSignal.any([shutdown, stopped.signal]);
  const attempts = hostAttempts(ports, ending);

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

  /** Settle old effects and continue an approved publication, if one is saved. */
  async function recover() {
    const found = slot.read();
    // Only the process that claimed can learn what a lost answer said, so ask
    // before this one takes its place.
    if (found?.phase === "claiming")
      await attempts.askClaim(found.offer, found.claim);
    await patiently(ports.takeOver);
    const held = slot.read();
    if (held?.phase === "launched" && held.process)
      await endLeftover(held.process, CLEANUP_MS, clock);
    await ports.ledger?.recover();
    if (!held || held.phase === "claiming") return;
    const { workId, attempt } = held.grant;
    log("recovered", { workId, attempt, phase: held.phase });
    const resume = held.phase === "launched" && ports.resume?.(held);
    if (!resume) {
      await attempts.release(held.offer, held.grant, reasonOf(held));
      return;
    }
    current = resumePublication(held, resume);
  }

  async function resumePublication(
    { offer, grant }: Exclude<Held, { phase: "claiming" }>,
    resume: NonNullable<ReturnType<ResumePublication>>,
  ) {
    const stoppedAttempt = new AbortController();
    const signal = AbortSignal.any([ending, stoppedAttempt.signal]);
    let reason: ReleaseReason = "completed";
    const stop = (why: CancelReason) => {
      log("stopping", { workId: grant.workId, reason: why });
      if (why === "work-stopped") reason = "stopped";
      else reason = "host-shutdown";
      stoppedAttempt.abort(why);
    };
    try {
      {
        await using lease = keepLease(hub, clock, grant, stop, true);
        renewNow = lease.renewNow;
        renewNow();
        await resume({ signal, obstacle: lease.obstacle, recheck: renewNow });
      }
      if (!ending.aborted) await attempts.release(offer, grant, reason);
    } catch (error) {
      failure ??= { error };
      stopped.abort();
    } finally {
      renewNow = nothing;
      current = undefined;
      poll.abort();
    }
  }

  let current: Promise<void> | undefined;
  const nothing = () => undefined;
  let renewNow: () => void = nothing;
  let failure: { readonly error: unknown } | undefined;
  /** Ends the held poll when the slot is free again. */
  let poll = new AbortController();
  const considered = new Set<string>();

  /** Take the first offer this host can have. True: an offer before it may be
   * claimed later, so ask for it again. */
  async function takeFirst(offers: readonly Offer[]): Promise<boolean> {
    let isRefusedForNow = false;
    for (const offer of offers) {
      considered.add(offer.offerId);
      const outcome = await attempts.take(offer, (renew) => {
        renewNow = renew;
      });
      if (outcome === "done" || ending.aborted) return isRefusedForNow;
      if (outcome === "refused") continue;
      considered.delete(offer.offerId);
      isRefusedForNow = true;
    }
    return isRefusedForNow;
  }

  async function takeOne(offers: readonly Offer[]) {
    try {
      // The feed leaves out an offer that cannot be claimed yet. Should it
      // serve one all the same, the pause keeps the claims apart.
      if (await takeFirst(offers)) await pause(RETRY_MS, ending);
    } catch (error) {
      failure ??= { error };
      stopped.abort();
    } finally {
      renewNow = nothing;
      current = undefined;
      poll.abort();
    }
  }

  function receive(events: Feed["events"]) {
    for (const event of events)
      if (event.kind === "work.publication.approved")
        ports.publicationApproved?.(event);
    if (events.some(({ kind }) => kind !== "work.offered")) renewNow();
    const fresh = events.flatMap((event) =>
      event.kind === "work.offered" && !considered.has(event.payload.offerId)
        ? [event.payload]
        : [],
    );
    if (fresh.length > 0 && !current && !config.isPaused())
      current = takeOne(fresh);
  }

  let nextRecovery = clock.now() + RECOVER_MS;
  async function serviceIdle(isFree: boolean) {
    if (current !== undefined) return;
    if (clock.now() >= nextRecovery) {
      await ports.ledger?.recover();
      nextRecovery = clock.now() + RECOVER_MS;
    }
    if (isFree) await mergeWhileIdle();
  }

  async function mergeWhileIdle() {
    try {
      await ports.mergeTick?.(ending);
    } catch (error) {
      log("merge-publisher-waiting", {
        reason:
          error instanceof HubRefusal
            ? error.code
            : error instanceof SettingsProblem
              ? error.message
              : "unanswered",
      });
    }
  }

  async function follow() {
    let cursor: string | null = null;
    let wasFree = false;
    while (!ending.aborted) {
      const isFree = !current && !config.isPaused();
      // Offers that passed while the host took none may still be open.
      if (isFree && !wasFree) cursor = null;
      await serviceIdle(isFree);
      wasFree = isFree;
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
    log("following", { paused: config.isPaused() });
    await follow();
  } catch (error) {
    if (ending.aborted && mayAnswerLater(error)) return true;
    failure ??= { error };
  } finally {
    stopped.abort();
    await current;
  }
  if (!failure) return true;
  if (isDisowned(failure.error)) {
    log("disowned", { reason: String(failure.error) });
    return false;
  }
  throw failure.error;
}
