import { join } from "node:path";
// Scope: the host's loop. It first settles what an earlier process left, then
// follows the feed and takes offers while a slot is free. The feed is followed
// while attempts run, because that is how a stop arrives at once.
import {
  EnrollmentFailure,
  HubRefusal,
} from "@jig/protocol/enrollment-failure";
import { diskRefusal } from "../disk-refusal.ts";
import { removePrivate, writePrivate } from "../private-file.ts";
import { SettingsProblem } from "../publisher/settings.ts";
import type { Decline } from "./attempt-refusal.ts";
import { type HostPorts, hostAttempts, type Taken } from "./attempt.ts";
import type { HostConfig } from "./config.ts";
import { cutOffEnd } from "./cut-off.ts";
import { diskWaits } from "./disk-waits.ts";
import { pickupRefusalRelease } from "./finished.ts";
import {
  type CancelReason,
  CLEANUP_MS,
  harnessTakes,
  questionsTaken,
} from "./harness.ts";
import {
  hubUnreachable,
  isDisowned,
  mayAnswerLater,
  type ReleaseReason,
  type Renewal,
  signatureRetries,
} from "./hub.ts";
import { keepLease, pause, untilAnswered } from "./lease.ts";
import type { ClaimUndoLease } from "./linear-claim.ts";
import { keepOwnerLeases } from "./owner-chores.ts";
import { endLeftover } from "./process.ts";
import { harnessOf, releaseName } from "./release-in-force.ts";
import type { ResumePublication } from "./publication.ts";
import { inputSweep } from "./failures.ts";
import { type MemoryReading, memoryRoom, readMemory } from "./memory.ts";
import { reloadedRunners } from "./runner-reload.ts";
import { openRunners } from "./runners.ts";
import { quotaPrivatePaths } from "./quotas.ts";
import { openSeats } from "./seats.ts";
import type { Held, Offer, Refused, Slot } from "./slot.ts";
import { statusReport } from "./status.ts";
import { endAfterUndo, trackerOfClaim } from "./tracker-port.ts";
import { hostPreparations } from "./workspace.ts";

const RETRY_MS = 5_000;
const RECOVER_MS = 60_000;
/** More than a full disk still takes into a file. */
const TRIAL_BYTES = 16 << 10;
/** When a harness that did not say whether it takes questions is asked again. */
const PROBE_MS = 600_000;
/** What a renewal says while no other attempt may take the work. The Hub fences
 * the lease of an earlier process only while the lease is unexpired. */
const STILL_OURS = new Set<Renewal["status"]>([
  "renewed",
  "work-stopped",
  "incarnation-fenced",
]);

/** Whether a renewal still keeps another attempt from the work now that its
 * lease may have run out. A stop ends the lease without another attempt taking
 * it; the other answers hold it only until the lease ends. */
const stillOurs = (renewal: Renewal, nowMs: number) => {
  if (!STILL_OURS.has(renewal.status)) return false;
  if (renewal.status === "work-stopped" && renewal.stopReason !== "hold")
    return true;
  return nowMs < renewal.endsAtMs;
};

/** How the agent of an earlier process ended, if there was one. */
const agentEnd = (
  held: Extract<Held, { phase: "granted" | "launched" }>,
): Pick<ClaimUndoLease, "afterLaunch" | "refused"> =>
  held.phase === "launched"
    ? {
        afterLaunch: held.refused ? "refusal" : "shutdown",
        refused: held.refused,
      }
    : {};

type Feed = Awaited<ReturnType<HostPorts["hub"]["feed"]>>;

export interface LoopPorts extends Omit<HostPorts, "disk"> {
  /** Become the host's one process: the hub fences every earlier one. */
  readonly takeOver: () => Promise<unknown>;
  readonly resume?: ResumePublication;
  /** The host's memory, which only a test fakes. */
  readonly readMemory?: () => MemoryReading;
  /** A request to reread the host configuration between offer admissions. */
  readonly reload?: {
    readonly events: EventTarget;
    readonly read: () => HostConfig;
  };
}

/** How the lease of an attempt ends that an earlier process held. The Hub gives
 * an issue its attempt back if no launch was admitted, so that the next one goes
 * on with a claim that was cut off. */
type EndingAttempt = Exclude<Held, { phase: "claiming" | "cleanup" }>;

const reasonOf = (held: EndingAttempt) => {
  if (held.phase === "ending") return held.reason;
  const refused = held.phase === "launched" ? held.refused : undefined;
  return (
    (refused && releaseRefusal(held.offer, refused)) ??
    cutOffEnd(held, held.grant)
  );
};

/** How the lease of an attempt ends that an earlier process left. A follow-up
 * that no agent started on was cut off as well, and no refusal of the work. */
const leftEnd = (held: EndingAttempt) =>
  held.phase === "granted" && held.offer.target.targetKind === "followup"
    ? "host-shutdown"
    : reasonOf(held);

const releaseRefusal = (offer: Offer, refusal: Refused) =>
  offer.target.targetKind === "pickup"
    ? pickupRefusalRelease(refusal)
    : undefined;

/** Follow the hub until `shutdown`, or until the hub takes another process
 * for this host, which returns false. */
export async function runHost(
  ports: LoopPorts,
  shutdown: AbortSignal,
): Promise<boolean> {
  const { hub, slots, clock, log, reload } = ports;
  let listed = ports.config.runners;
  const stopped = new AbortController();
  const ending = AbortSignal.any([shutdown, stopped.signal]);
  const disk = diskWaits(
    log,
    () => {
      poll.abort();
      status.diskChanged();
    },
    ending,
  );
  const config: HostConfig = {
    ...ports.config,
    // What it could not keep would only be more.
    isPaused: () => ports.config.isPaused() || disk.waiting().length > 0,
    get runners() {
      return listed;
    },
  };
  /** Ends the held poll when more can be taken. */
  let poll = new AbortController();
  const runners = openRunners({
    config,
    unitSignIn: ports.signIn ?? {},
    forEvery: {
      ...(ports.mergePrivatePaths
        ? { JIG_MERGE_PRIVATE_PATHS: JSON.stringify(ports.mergePrivatePaths) }
        : {}),
      ...quotaPrivatePaths(config.runners),
    },
    clock,
    log,
    changed: (skipped) => status.say(skipped),
  });
  const seats = openSeats(
    config,
    runners.isUsable,
    () => {
      poll.abort();
      status.freed();
    },
    join(config.state, `${config.instance}.runner-turns.json`),
    runners.isUnread,
    config.memory &&
      memoryRoom(
        config.memory,
        ports.readMemory ?? readMemory,
        clock,
        log,
        () => status.say(runners.skippedRunners()),
      ),
    runners.weeklyReset,
  );
  const blockedUntil = () =>
    config.isPaused()
      ? undefined
      : runners.capacityUntil(
          config.runners.filter(({ weight }) => weight !== 0),
        );
  const status = statusReport({ hub, clock, log, config }, seats, ending, {
    accounts: runners.accountBudgets,
    blockedUntil,
    toolHolds: runners.toolHolds,
    diskWaits: disk.waiting,
  });
  const preparing = ports.preparing ?? hostPreparations(config);
  const openAttempts = () =>
    hostAttempts(
      {
        ...ports,
        disk,
        preparing,
        config: { ...config },
        testPostgresReady: status.providesTestPostgres,
      },
      seats,
      runners,
      ending,
      status.place,
    );
  let attempts = openAttempts();

  let reloadPending = false;
  function requestReload() {
    reloadPending = true;
    poll.abort();
  }

  function reloadIfAsked() {
    if (!reload || !reloadPending) return;
    reloadPending = false;
    let next: HostConfig["runners"];
    try {
      next = reloadedRunners(config, reload.read());
    } catch (error) {
      if (!(error instanceof EnrollmentFailure)) throw error;
      log("runner-settings-refused", { reason: error.message });
      return;
    }
    if (next !== listed) {
      listed = next;
      // A pinned issue or pickup tier may route differently on its next offer.
      attempts = openAttempts();
      unreadOffers = true;
      status.settingsChanged(runners.skippedRunners());
    }
    log("runner-settings-reloaded");
  }

  async function patiently(ask: () => Promise<unknown>) {
    const signatures = signatureRetries();
    for (;;)
      try {
        await ask();
        return;
      } catch (error) {
        if (
          ending.aborted ||
          (!mayAnswerLater(error) && !signatures.allows(error))
        )
          throw error;
        log("hub-unavailable", { reason: String(error) });
        await pause(RETRY_MS, ending);
      }
  }

  /** Take back a claim that an earlier process left without a live agent.
   * Until this host's lease is released or lapses, no other attempt may take it.
   * The lease of the earlier process is fenced and cannot be renewed, so the
   * Hub's answer to a renewal is what says so, and not the grant's first end. */
  async function giveBack(
    held: Extract<Held, { phase: "granted" | "launched" }>,
  ) {
    const { grant, claim } = held;
    const tracker = trackerOfClaim(ports, grant.workId);
    if (!claim || !tracker || ending.aborted) return;
    let last: Renewal | undefined;
    const holds = async () => {
      last = await untilAnswered(() => hub.renew(grant), ending).catch(
        () => undefined,
      );
      return last !== undefined && stillOurs(last, clock.now());
    };
    const live = (needsMs = 0) =>
      last !== undefined && stillOurs(last, clock.now() + needsMs);
    // In quarantine the Hub renews nothing, which says nothing of the lease.
    const isOver = () =>
      last !== undefined && last.status !== "quarantine-active" && !live();
    // Without the lease nothing is written. What a Jira claim left is told.
    if (!(await holds()) && !claim.intent) return;
    const lease = { holds, live, isOver, ...agentEnd(held) };
    return await tracker.undoClaim(grant, claim, ending, lease, held.offer);
  }

  /** Finish what an earlier process left of an attempt, and say how its lease
   * ends. An interrupted or unproved end stays available for recovery. */
  async function settle(
    held: EndingAttempt,
  ): Promise<ReleaseReason | "worker-exit-pending" | undefined> {
    const refused = held.phase === "launched" ? held.refused : undefined;
    if (refused) runners.learnSaved(refused);
    if (held.phase !== "ending") {
      const undone = await giveBack(held);
      if (ending.aborted) return undefined;
      if (undone === "worker-exit-pending") return undone;
      if (undone) return endAfterUndo[undone];
    }
    if (!refused) return leftEnd(held);
    const isTold =
      !releaseRefusal(held.offer, refused) &&
      (await ports.refused?.(held, refused, ending));
    if (ending.aborted) return undefined;
    return isTold ? "completed" : reasonOf(held);
  }

  /** Keep the slot while a stopped worker's exit is still unproved. Each
   * pass checks the old lease before writing anything back to Linear. */
  async function waitForWorkerExit(slot: Slot, held: EndingAttempt) {
    for (;;) {
      await pause(RETRY_MS, ending);
      if (ending.aborted) return;
      await ports.ledger?.recover();
      const reason = await settle(held);
      if (reason === "worker-exit-pending") continue;
      if (reason)
        await attempts.release(slot, held.offer, held.grant, reason, false);
      return;
    }
  }

  let owning: Promise<void> | undefined;
  /** End the attempts an earlier process held, except those whose saved result
   * can still be published: they go on. */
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
      if (!held || held.phase === "claiming" || held.phase === "cleanup")
        continue;
      const { workId, attempt } = held.grant;
      log("recovered", { workId, attempt, phase: held.phase });
      const resume = held.phase === "launched" && ports.resume?.(held);
      if (resume) resumePublication(slot, held, resume);
      else {
        const reason = await settle(held);
        if (reason === "worker-exit-pending") {
          log("claim-waiting-for-exit", { workId, attempt });
          const { leave } = seats.hold();
          void keepTrack({
            renewNow: () => undefined,
            ended: waitForWorkerExit(slot, held).finally(leave),
          });
        } else if (reason)
          await attempts.release(slot, held.offer, held.grant, reason, false);
      }
    }
    // Beside everything else: the chores are optional, so neither a refusal
    // nor a Hub that does not answer may keep ordinary work waiting. Only once
    // the earlier process's attempts are settled: a fetch of the opt-in that
    // ran beside that settling left a killed process's launch running.
    owning = keepOwnerLeases(config, hub, clock, log, ending);
  }

  /** Carry on with a saved publication. It keeps a place of the host's limit
   * until its agent has surely ended and the Hub has its result. */
  function resumePublication(
    slot: Slot,
    held: Extract<Held, { phase: "launched" }>,
    resume: NonNullable<ReturnType<ResumePublication>>,
  ) {
    const { offer, grant } = held;
    const place = seats.hold();
    const stoppedAttempt = new AbortController();
    const signal = AbortSignal.any([ending, stoppedAttempt.signal]);
    let reason: ReleaseReason = "completed";
    const stop = (why: CancelReason) => {
      log("stopping", { workId: grant.workId, reason: why });
      reason = why === "work-stopped" ? "stopped" : "host-shutdown";
      stoppedAttempt.abort(why);
    };
    const lease = keepLease(hub, clock, grant, stop, true);
    let isProposed = false;
    const renewNow = () => {
      if (isProposed) lease.renewNow();
    };
    // The Hub never had the result, so nothing was written for it, and the
    // tracker's claim goes back as after an agent that did not answer.
    const isUnheard = () => !isProposed && reason === "host-shutdown";
    const ended = (async () => {
      try {
        {
          await using kept = lease;
          await disk.until(
            grant,
            async (noted) => {
              const over = await resume({
                proposed() {
                  isProposed = true;
                  place.proposed();
                  renewNow();
                },
                signal,
                obstacle: kept.obstacle,
                recheck: kept.renewNow,
                leaseWake: kept.wakeSignal,
                noted,
              });
              if (!signal.aborted) reason = over ?? reason;
            },
            signal,
          );
        }
        const undone = isUnheard() ? await giveBack(held) : undefined;
        if (undone === "worker-exit-pending")
          return await waitForWorkerExit(slot, held);
        const end = undone ? endAfterUndo[undone] : reason;
        if (end && !ending.aborted)
          await attempts.release(slot, offer, grant, end, false);
      } finally {
        place.leave();
      }
    })();
    void keepTrack({ renewNow, ended });
  }

  const open = new Set<Taken>();
  let taking: Promise<void> | undefined;
  let failure: { readonly error: unknown } | undefined;
  const considered = new Set<string>();
  /** Offers that were passed over may still be open. `unless` names the runners
   * that were free and did not suit: with the same ones, looking again finds
   * nothing new. */
  let missed: { readonly unless?: string } | undefined;
  /** A batch arrived while another offer's checks were still running. */
  let unreadOffers = false;
  const canRetry = () =>
    !taking &&
    (unreadOffers ||
      (missed !== undefined &&
        !config.isPaused() &&
        seats.open() !== "" &&
        missed.unless !== seats.open()));

  /** What this host cannot account for ends every attempt of it. A write that
   * the disk refused does not: what it leaves open is on disk for the next
   * process. */
  function fail(error: unknown) {
    const code = diskRefusal(error);
    if (code) return log("disk-refused", { code, reason: String(error) });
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

  async function decline(offer: Offer, refusal: Decline) {
    status.checkPause();
    // These declines rely on the sample that describes the constraint.
    if (
      ["no-capacity", "draining", "account-wall", "policy-refused"].includes(
        refusal.reason,
      )
    ) {
      const sent = await Promise.race([
        Promise.resolve(status.ended()).then(() => true),
        pause(2_000, ending).then(() => false),
      ]);
      if (!sent || !status.hasCurrentReport()) return "refused-for-now";
    }
    try {
      return (await hub.decline(
        offer,
        refusal.reason,
        ending,
        refusal.toolRetryAtMs,
      ))
        ? "refused"
        : refusal.legacy;
    } catch (error) {
      if (ending.aborted) return "refused";
      if (mayAnswerLater(error)) return "refused-for-now";
      if (error instanceof HubRefusal && error.code === "stale-revision")
        return refusal.legacy;
      if (isDisowned(error)) throw error;
      log("decline-refused", { workId: offer.workId, reason: String(error) });
      return refusal.legacy;
    }
  }

  /** Nothing is claimed when the disk refuses what goes before the claim. The
   * host then waits until it takes a file, and looks at the offers again. */
  async function takeWithRoom(offer: Offer) {
    try {
      return await attempts.take(offer);
    } catch (error) {
      const code = diskRefusal(error);
      if (!code) throw error;
      log("not-claimed", {
        workId: offer.workId,
        reason: `The disk refuses writes (${code})`,
      });
      const trial = join(config.state, `${config.instance}.disk-trial`);
      await disk.until(offer, () => {
        writePrivate(trial, "-".repeat(TRIAL_BYTES));
        removePrivate(trial);
      });
      return "refused-for-now";
    }
  }

  async function takeOne(offer: Offer): Promise<boolean> {
    const answer = await takeWithRoom(offer);
    const free = seats.open();
    const refusal =
      typeof answer === "object" && "reason" in answer ? answer : undefined;
    if (refusal?.legacy === "interrupted") {
      // Look at the open offers again after `resume`.
      missed = {};
      return false;
    }
    const taken = refusal ? await decline(offer, refusal) : answer;
    if (taken === "refused-for-now") return true;
    if (taken === "no-runner") {
      missed ??= refusal?.reason === "draining" ? {} : { unless: free };
      return false;
    }
    considered.add(offer.offerId);
    if (typeof taken === "object" && "ended" in taken) void keepTrack(taken);
    return false;
  }

  async function takeFrom(offers: readonly Offer[]) {
    let isRefusedForNow = false;
    try {
      for (const offer of offers) {
        if (ending.aborted) break;
        reloadIfAsked();
        isRefusedForNow = (await takeOne(offer)) || isRefusedForNow;
      }
      if (isRefusedForNow) {
        missed = {};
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
    if (!taking) taking = takeFrom(fresh);
    else unreadOffers = true;
  }

  const sweepInputs = inputSweep(ports);
  let nextRecovery = clock.now() + RECOVER_MS;
  let recovering: Promise<void> | undefined;
  /** Look for the end of every open effect now and then. The feed goes on
   * meanwhile, because a destination may take long to answer. */
  function recoverNowAndThen() {
    if (recovering || clock.now() < nextRecovery) return;
    recovering = Promise.resolve()
      .then(sweepInputs)
      .then(() => ports.ledger?.recover())
      .then(() => attempts.sweepCleanup())
      .then(() => undefined, fail)
      .finally(() => {
        nextRecovery = clock.now() + RECOVER_MS;
        recovering = undefined;
      });
  }

  let nextProbe = 0;
  let nextPostgresProbe = 0;
  let learnedOf = releaseName(config);
  /** An upgrade or a way back can bring another harness while this process
   * runs. What the last one said of itself is asked again. */
  function noticeRelease() {
    const name = releaseName(config);
    if (name === "" || name === learnedOf) return;
    learnedOf = name;
    nextProbe = 0;
    nextPostgresProbe = 0;
    hub.forgetQuestions();
    status.forgetTestPostgres();
    log("harness-changed", { manifest: name });
  }
  /** When to ask again: never, unless it could not say, or another release is
   * in force by now. */
  const askAgainAt = (isKnown: boolean, asked: string) =>
    isKnown && asked === learnedOf
      ? Number.POSITIVE_INFINITY
      : clock.now() + PROBE_MS;

  let probing: Promise<void> | undefined;
  /** Carry questions once the installed harness says that its agents may ask:
   * those of pickups, and then those of follow-ups, which an older one does
   * not know. */
  function learnQuestions() {
    if (probing || clock.now() < nextProbe) return;
    const asked = learnedOf;
    probing = questionsTaken(harnessOf(config), ending)
      .then(({ words, isKnown }) => {
        nextProbe = askAgainAt(isKnown, asked);
        if (asked !== learnedOf) return;
        for (const word of words) hub.enableQuestions(word);
      }, fail)
      .finally(() => {
        probing = undefined;
      });
  }

  let probingPostgres: Promise<void> | undefined;
  let saidPostgres = false;
  /** Advertise the configured PostgreSQL majors once the pinned harness takes
   * managed pickups with a private database. A probe that could not answer is
   * asked again, as the questions probe is. */
  function learnTestPostgres() {
    if (
      !config.testPostgresMajors?.length ||
      probingPostgres ||
      clock.now() < nextPostgresProbe
    )
      return;
    const asked = learnedOf;
    probingPostgres = harnessTakes(harnessOf(config), "testPostgres", ending)
      .then((takes) => {
        nextPostgresProbe = askAgainAt(takes !== undefined, asked);
        if (asked !== learnedOf) return;
        if (takes) status.enableTestPostgres();
        else if (takes === false && !saidPostgres) {
          saidPostgres = true;
          log("test-postgres-unavailable", {
            reason: "The pinned harness did not confirm PostgreSQL support",
          });
        }
      }, fail)
      .finally(() => {
        probingPostgres = undefined;
      });
  }

  let merging: Promise<void> | undefined;
  /** Send the dashboard's merges one step at a time beside the attempts,
   * unless the owner paused the host. They take no slot. */
  function mergeNowAndThen() {
    if (!ports.mergeTick || merging || config.isPaused()) return;
    merging = mergeOnce().finally(() => {
      merging = undefined;
    });
  }

  async function mergeOnce() {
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

  let reading: Promise<void> | undefined;
  function refreshBudgets() {
    if (reading !== undefined) return;
    reading = runners
      .refreshBudgets(ending)
      .then((read) => {
        if (read) status.say(runners.skippedRunners());
      })
      .catch(() => {
        if (!ending.aborted) log("budget-read-unavailable");
      })
      .finally(() => {
        reading = undefined;
      });
  }

  function wakeOpenOnReset(reset: boolean | undefined) {
    if (!reset) return;
    for (const { renewNow } of open) renewNow();
  }

  function preparePoll() {
    if (!taking) reloadIfAsked();
    status.checkPause();
    recoverNowAndThen();
    mergeNowAndThen();
    noticeRelease();
    learnQuestions();
    learnTestPostgres();
    runners.lookAgain();
    seats.recount();
    status.refresh();
    refreshBudgets();
  }

  function reportFeedFailure(error: unknown) {
    if (!hubUnreachable(error)) log("feed-failed", { reason: String(error) });
  }

  async function follow() {
    let cursor: string | null = null;
    const signatures = signatureRetries();
    while (!ending.aborted) {
      preparePoll();
      if (canRetry()) {
        unreadOffers = false;
        missed = undefined;
        cursor = null;
      }
      poll = new AbortController();
      const signal = AbortSignal.any([ending, poll.signal]);
      // A runner passed over can come back while the feed waits, as when its
      // sign-in appears. Looking again reports its room without an offer.
      const looking = setInterval(() => {
        if (runners.needsSkipCheck()) runners.lookAgain();
      }, RETRY_MS);
      try {
        const batch = await hub.feed(cursor, signal).finally(() => {
          clearInterval(looking);
        });
        signatures.reset();
        ({ cursor } = batch);
        wakeOpenOnReset(batch.reset);
        receive(batch.events);
      } catch (error) {
        if (signal.aborted) continue;
        if (error instanceof HubRefusal && error.code === "invalid-cursor")
          cursor = null;
        else if (!mayAnswerLater(error) && !signatures.allows(error))
          throw error;
        reportFeedFailure(error);
        await pause(RETRY_MS, signal);
      }
    }
  }

  reload?.events.addEventListener("reload", requestReload);
  try {
    await recover();
    runners.recovered();
    // It also ends what the last process said of its runners.
    runners.lookAgain();
    status.checkPause();
    status.say(runners.skippedRunners());
    learnQuestions();
    await probing;
    log("following", { paused: config.isPaused(), limit: config.limit });
    await follow();
  } catch (error) {
    if (ending.aborted && (mayAnswerLater(error) || diskRefusal(error)))
      return true;
    failure ??= { error };
  } finally {
    reload?.events.removeEventListener("reload", requestReload);
    stopped.abort();
    await taking;
    await Promise.allSettled([...open].map(({ ended }) => ended));
    await recovering;
    await reading;
    await owning;
    await status.ended();
    await merging;
    await probing;
  }
  if (!failure) return true;
  if (isDisowned(failure.error)) {
    log("disowned", { reason: String(failure.error) });
    return false;
  }
  throw failure.error;
}
