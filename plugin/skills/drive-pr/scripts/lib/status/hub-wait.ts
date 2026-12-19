/**
 * A waiting status probe held on the hub's change feed instead of a sleep
 * between polls
 * ([design/control-plane.md § The change feed](../../../../../../design/control-plane.md#the-change-feed)).
 *
 * On a host enrolled in a hub, a wait for the reviewer or for the forge to
 * show a push asks the hub's `changes` for this pull request alone, with the
 * host's watch credential, and makes no forge call until the answer says the
 * pull request moved. Woken, the probe polls once, no sooner than one
 * `--interval` after its last poll and within the quota policy, and hands the
 * kinds that moved to the waiting cache (`waiting-cache.ts`), which, where it
 * can reuse the report it held, reads only those kinds' detectors. Without a
 * wake the probe still polls once the
 * wait reaches the backoff's ceiling (`review.reviewer_poll_max_seconds`),
 * as an unchanged pull request does without a hub: a reviewer's run that
 * stalls changes nothing the feed carries, and only a read sees it.
 *
 * A cursor is taken before each iteration's forge work when none is held
 * (`mark`), so a change that work makes always lands after the cursor. A
 * call the hub fails costs at most one `--interval` from when it was sent,
 * and a hub that hangs at most the call's deadline — which carries the
 * hold the call asks for, so it is not bounded by the interval — then a
 * poll. A refusal that rate-limits holds the next poll and hub call until
 * both the transport's fallback and any signed retry have elapsed, and the
 * hold gates the iteration's forge work, so nothing reads or mutates the
 * forge during it. The probe then waits as without a hub for at least a
 * minute before asking the hub again, honoring any longer retry time.
 * A call the hub answers `changes-busy` (another writer held its database
 * when the call took its hold) is no failure of the feed: the wait keeps
 * its cursor and asks again once the signed retry time, shorter than that
 * minute, has passed. After `BUSY_IN_ROW` such answers in a row, a lock
 * that long is treated as a failure, and the probe rests.
 * Every call, its slack included, ends by the deadline's final margin, so
 * an evaluation the quota allows can still start before `--timeout`.
 * No held call is sent sooner than a second after the one
 * before. The quota policy is re-read after each sleep — a hold's
 * included — and immediately before each poll, as `StatusPollPacing.wait`
 * does, so a balance exhausted by another process during the held calls
 * still defers the poll. Each wait records the base-interval polls it
 * stood in for in the outbound ledger
 * (`drive-status hub poll skipped`) and adds each to the host's count for
 * the UTC day it would have happened in, which the dispatcher reports to
 * the hub.
 */
import { type Clock, systemClock } from "../../../../../shared/clock.ts";
import type { Failure, Outcome } from "../../../../../shared/outcome.ts";
import { outboundOf } from "../../../../../shared/outbound/failure.ts";
import { isoFromMs } from "../../../../../shared/time.ts";
import type { ChangeKind } from "../../../../../hub/core/change-kinds.ts";
import { CHANGES_BUSY_CODE } from "../../../../../hub/core/host-wire.ts";
import { countDrivePollsSaved } from "../../../../../hub/host/drive-polls.ts";
import {
  hostHubWatch,
  type WatchAnswer,
  watchPull,
} from "../../../../../hub/host/watch.ts";
import { reviewerPollMaxSeconds } from "../../../../../shared/drive/overlay.ts";
import type { StatusReport } from "./evaluate.ts";
import { type HubReads, hubReadsFor } from "./hub-copy.ts";
import {
  FINAL_EVALUATION_MARGIN_MS,
  pollFingerprint,
  type StatusPollPacing,
} from "./poll-pacing.ts";

/** How long a wait asks the hub to hold one call: inside the 30-second poll interval. */
export const HUB_HOLD_MS = 20_000;
/** A held call's deadline beyond its hold. */
const CALL_SLACK_MS = 5_000;
/** The deadline of the call that takes a cursor, which the hub answers at once. */
const MARK_MS = 2_000;
/** How long a failed call keeps the probe from asking the hub again. */
export const HUB_RETRY_MS = 60_000;
/** The least time between two held calls, so a hub that answers a hold at once cannot be asked back to back. */
export const CALL_SPACING_MS = 1_000;
/** How many `changes-busy` answers in a row are asked again before the probe rests as after a failure. */
export const BUSY_IN_ROW = 5;
/** The shortest hold worth a call; with less time left the probe sleeps to its poll. */
const MIN_HOLD_MS = 1_000;

/** The waits the feed can end: each waits on a push, a check, a review or a comment. */
const FEED_WAITS = new Set(["AWAITING_REVIEWER", "STALE_REVIEW", "HEAD_LAG"]);

export interface HubWaitDependencies extends Clock {
  /** One `changes` call for this pull request. */
  watch(
    cursor: string | null,
    holdMs: number,
    timeoutMs: number,
  ): Promise<Outcome<WatchAnswer>>;
  /** Add `polls` not made to the host's count for the UTC day of `at`. */
  countSaved(polls: number, at: number): void;
  /** A line for the probe's log. */
  note(line: string): void;
}

export class HubWait {
  /** The run's evaluations through the hub's copy of the pull request (`hub-copy.ts`). */
  reads?: HubReads;
  private cursor: string | null = null;
  private restUntil = 0;
  private busyRetry = false;
  private retryUntil = 0;
  private moved: readonly ChangeKind[] | null = null;
  private lastCallAt = Number.NEGATIVE_INFINITY;
  private busyInRow = 0;
  private readonly baseMs: number;
  private readonly ceilingMs: number;
  private readonly pacing: StatusPollPacing;
  private readonly deps: HubWaitDependencies;

  constructor(
    baseMs: number,
    ceilingMs: number,
    pacing: StatusPollPacing,
    deps: HubWaitDependencies,
  ) {
    this.baseMs = baseMs;
    this.ceilingMs = Math.max(baseMs, ceilingMs);
    this.pacing = pacing;
    this.deps = deps;
  }

  /** Whether the feed can end a wait in `state`; any other waits as without a hub. */
  static holds(state: string): boolean {
    return FEED_WAITS.has(state);
  }

  /**
   * Take a cursor before an iteration's forge work, so a change that work
   * makes lands after the cursor. The hub answers a first call at once,
   * with every kind to resynchronize; the evaluation that follows reads
   * every kind, so that answer asks for nothing more. The call ends by the
   * deadline's final margin, so the evaluation after it still starts
   * before `deadline`; inside that margin none is made.
   */
  async mark(deadline = Number.POSITIVE_INFINITY): Promise<void> {
    const now = this.deps.now();
    if (this.cursor !== null || now < this.restUntil) return;
    const timeoutMs = Math.min(
      MARK_MS,
      deadline - FINAL_EVALUATION_MARGIN_MS - now,
    );
    if (timeoutMs < 1) return;
    const answer = await this.deps.watch(null, 0, timeoutMs);
    if (answer.ok) {
      this.busyInRow = 0;
      this.cursor = answer.value.cursor;
      return;
    }
    const retryAt = this.busyRetryAt(answer.failure);
    // A busy hub takes the cursor at the next evaluation, after its retry time.
    this.busyRetry = retryAt !== null;
    if (retryAt === null) this.rest(answer.failure);
    else this.restUntil = retryAt;
  }

  /** The kinds the feed said moved before this poll, once; null for a poll the feed did not ask for. */
  takeMoved(): readonly ChangeKind[] | null {
    const moved = this.moved;
    this.moved = null;
    return moved;
  }

  /**
   * Before an iteration's forge work: take a cursor if none is held, wait
   * out a rate limit's hold on the poll — re-reading the quota policy as
   * the poll paths do, and recording the wait with the polls it stood in
   * for — and hand the kinds that moved to the waiting cache. False when
   * the hold extends past the deadline's final margin.
   */
  async beforeEvaluation(
    cache: { wokenBy(moved: readonly ChangeKind[] | null): void } | undefined,
    deadline: number,
  ): Promise<boolean> {
    await this.mark(deadline);
    const started = this.deps.now();
    if (started >= this.retryUntil) {
      cache?.wokenBy(this.takeMoved());
      return true;
    }
    if (this.retryUntil >= deadline - FINAL_EVALUATION_MARGIN_MS) return false;
    await this.sleepToPoll(started, this.retryUntil, deadline);
    if (!this.finish(started, deadline)) return false;
    cache?.wokenBy(this.takeMoved());
    return true;
  }

  /**
   * A busy hub's retry is a short rest: take the cursor at its time, and wait
   * on the feed with it, rather than polling a full interval later.
   */
  private async takeCursorAfterBusy(
    started: number,
    margin: number,
    deadline: number,
  ): Promise<void> {
    if (this.cursor !== null || !this.busyRetry) return;
    if (started >= this.restUntil || this.restUntil >= margin) return;
    await this.sleepUntil(this.restUntil);
    await this.mark(deadline);
  }

  /** Wait as `StatusPollPacing.wait` does, on the feed where it can; true when the caller polls now. */
  async wait(
    signal: string,
    deadline: number,
    maximumMs?: number,
  ): Promise<boolean> {
    this.moved = null;
    const started = this.deps.now();
    const margin = deadline - FINAL_EVALUATION_MARGIN_MS;
    // A poll inside the final margin was the deadline's final evaluation.
    if (started >= margin) {
      if (started < deadline) await this.deps.sleep(deadline - started);
      return false;
    }
    await this.takeCursorAfterBusy(started, margin, deadline);
    const waitStart = this.deps.now();
    if (this.cursor === null || waitStart < this.restUntil)
      return this.pacing.wait(signal, deadline, undefined, maximumMs);
    const ceiling = Math.max(this.baseMs, maximumMs ?? this.ceilingMs);
    const ceilingAt = started + ceiling;
    for (;;) {
      // The quota policy is re-read here and after each sleep below, as
      // `StatusPollPacing.wait` does, so a balance exhausted by another
      // process during the held calls still defers this wait's poll.
      const lastAt = this.pacing.pollWakeAt(started, ceilingAt, deadline);
      await this.sleepUntil(
        Math.min(this.lastCallAt + CALL_SPACING_MS, lastAt),
      );
      const now = this.deps.now();
      if (now >= lastAt) {
        await this.sleepToPoll(started, ceilingAt, deadline);
        break;
      }
      // The call, its slack included, ends by the final margin, so a hub
      // that hangs or answers late still leaves the deadline's final
      // evaluation its time. Its deadline carries the hold it asks for
      // (20 seconds plus slack) rather than the base interval: a held
      // call deliberately stands in for several intervals, and before the
      // deadline a held call and a hung one are indistinguishable.
      const timeoutMs = Math.min(HUB_HOLD_MS + CALL_SLACK_MS, margin - now);
      const holdMs = Math.min(
        HUB_HOLD_MS,
        lastAt - now,
        timeoutMs - CALL_SLACK_MS,
      );
      if (holdMs < MIN_HOLD_MS) {
        await this.sleepToPoll(started, ceilingAt, deadline);
        break;
      }
      this.lastCallAt = now;
      const answer = await this.held(this.cursor, holdMs, timeoutMs, lastAt);
      if (!answer.ok) {
        this.rest(answer.failure);
        return this.pollAfterRefusal(started, now, deadline);
      }
      this.cursor = answer.value.cursor;
      if (answer.value.moved.length > 0) {
        // A wake polls no sooner than one interval after the last poll.
        await this.sleepToPoll(started, started + this.baseMs, deadline);
        this.moved = answer.value.moved;
        break;
      }
    }
    return this.finish(started, deadline);
  }

  /**
   * One held call. A busy hub's answer stands for a hold with nothing
   * moved, taken once its retry time has passed (no later than `lastAt`),
   * so the wait goes on with the cursor it holds.
   */
  private async held(
    cursor: string | null,
    holdMs: number,
    timeoutMs: number,
    lastAt: number,
  ): Promise<Outcome<WatchAnswer>> {
    const answer = await this.deps.watch(cursor, holdMs, timeoutMs);
    if (answer.ok) {
      this.busyInRow = 0;
      return answer;
    }
    const retryAt = this.busyRetryAt(answer.failure);
    if (retryAt === null || cursor === null) return answer;
    await this.sleepUntil(Math.min(retryAt, lastAt));
    return { ok: true, value: { cursor, moved: [] } };
  }

  /** Allow one interval after an ordinary failure, or wait out a rate limit. */
  private async pollAfterRefusal(
    started: number,
    sentAt: number,
    deadline: number,
  ): Promise<boolean> {
    if (this.retryUntil >= deadline - FINAL_EVALUATION_MARGIN_MS) {
      // The hold outlasts the budget, but the wait still ran to the
      // deadline: record it with the polls it stood in for, as the path
      // that polls does.
      await this.sleepUntil(deadline);
      return this.finish(started, deadline);
    }
    await this.sleepToPoll(
      started,
      Math.max(sentAt + this.baseMs, this.retryUntil),
      deadline,
    );
    return this.finish(started, deadline);
  }

  /**
   * Sleep until the quota-constrained time a poll due at `pollAt` may
   * start, re-reading the quota policy after each sleep as
   * `StatusPollPacing.wait` does, so a balance exhausted while this wait
   * slept still defers the poll.
   */
  private async sleepToPoll(
    started: number,
    pollAt: number,
    deadline: number,
  ): Promise<void> {
    for (;;) {
      const at = this.pacing.pollWakeAt(started, pollAt, deadline);
      if (at <= this.deps.now()) return;
      await this.sleepUntil(at);
    }
  }

  private async sleepUntil(at: number): Promise<void> {
    const now = this.deps.now();
    if (at > now) await this.deps.sleep(at - now);
  }

  /**
   * When the hub answered `changes-busy` with a retry time shorter than the
   * rest after a failure, and fewer than `BUSY_IN_ROW` times in a row, the
   * time to ask it again; null otherwise, and for any other failure, which
   * rests.
   */
  private busyRetryAt(failure: Failure): number | null {
    const busy = failure.code === CHANGES_BUSY_CODE;
    this.busyInRow = busy ? this.busyInRow + 1 : 0;
    if (!busy || this.busyInRow >= BUSY_IN_ROW) {
      this.busyInRow = 0;
      return null;
    }
    const now = this.deps.now();
    const outbound = outboundOf(failure);
    const retryAt =
      outbound?.until ?? now + (outbound?.retryAfterMs ?? CALL_SPACING_MS);
    if (retryAt >= now + HUB_RETRY_MS) return null;
    this.deps.note(
      `the hub's change feed was busy (${failure.reason}); asking again in ${Math.max(0, Math.ceil((retryAt - now) / 1000))}s with the cursor it holds`,
    );
    return retryAt;
  }

  private rest(failure: Failure): void {
    const now = this.deps.now();
    const outbound = outboundOf(failure);
    this.cursor = null;
    this.busyRetry = false;
    const retryAt = outbound?.until ?? now + (outbound?.retryAfterMs ?? 0);
    this.retryUntil = outbound?.code === "rate-limited" ? retryAt : 0;
    this.restUntil = Math.max(now + HUB_RETRY_MS, retryAt);
    const next =
      this.retryUntil > now
        ? `next poll deferred for ${Math.ceil((this.retryUntil - now) / 1000)}s`
        : `polling as without a hub for ${Math.ceil((this.restUntil - now) / 1000)}s`;
    this.deps.note(
      `the hub's change feed did not answer (${failure.code}: ${failure.reason}); ${next}`,
    );
  }

  /** Record the wait, count the polls it stood in for, and say whether the caller polls now. */
  private finish(started: number, deadline: number): boolean {
    const ended = this.deps.now();
    const willPoll = ended < deadline;
    const skipped = Math.max(
      0,
      Math.floor((ended - started) / this.baseMs) - (willPoll ? 1 : 0),
    );
    this.pacing.recordWait(ended - started, skipped, "drive-status hub");
    // Each poll the wait stood in for would have happened at a multiple of
    // the base interval from the wait's start; it is counted for the UTC
    // day of that moment, so a wait spanning midnight attributes each day
    // its own.
    const perDay = new Map<string, { polls: number; at: number }>();
    for (let k = 1; k <= skipped; k++) {
      const at = started + k * this.baseMs;
      const day = isoFromMs(at).slice(0, 10);
      const counted = perDay.get(day);
      if (counted === undefined) perDay.set(day, { polls: 1, at });
      else {
        counted.polls += 1;
        counted.at = at;
      }
    }
    for (const { polls, at } of perDay.values())
      this.deps.countSaved(polls, at);
    return willPoll;
  }
}

/**
 * Wait before the next poll: on the feed where it can end this wait, else
 * as `StatusPollPacing` does. A reviewer's wait backs off up to its own
 * ceiling. True when the caller polls now.
 */
export function waitBeforePoll(
  pacing: StatusPollPacing,
  hub: HubWait | undefined,
  report: StatusReport,
  deadline: number,
): Promise<boolean> {
  const ceiling =
    report.state === "AWAITING_REVIEWER"
      ? reviewerPollMaxSeconds() * 1000
      : undefined;
  const signal = pollFingerprint(report);
  return hub !== undefined && HubWait.holds(report.state)
    ? hub.wait(signal, deadline, ceiling)
    : pacing.wait(signal, deadline, undefined, ceiling);
}

/**
 * The probe's wait on the feed for `owner/repo#pr`, with its evaluations'
 * reads through the hub's copy (`reads`), or undefined when it does not
 * poll (`--once`) or this host has no hub to watch through: no `hub` in its
 * machine file, or one it is not enrolled in, which the log names once.
 */
export function openHubWait(
  pacing: StatusPollPacing | undefined,
  baseMs: number,
  owner: string,
  repo: string,
  pr: string,
  clock: Clock = systemClock,
): HubWait | undefined {
  const pull = Number(pr);
  if (pacing === undefined || !Number.isSafeInteger(pull) || pull < 1)
    return undefined;
  const watch = hostHubWatch();
  const note = (line: string) => console.error(`drive-status.ts: ${line}`);
  if (!watch.ok) {
    note(`not waiting on the hub: ${watch.failure.reason}`);
    return undefined;
  }
  if (watch.value === null) return undefined;
  const hub = watch.value;
  const repository = `${owner}/${repo}`;
  const wait = new HubWait(baseMs, reviewerPollMaxSeconds() * 1000, pacing, {
    ...clock,
    watch: (cursor, holdMs, timeoutMs) =>
      watchPull(hub, { repository, pull }, { cursor, holdMs, timeoutMs }),
    countSaved(polls, at) {
      const counted = countDrivePollsSaved(repository, polls, at);
      if (!counted.ok) note(counted.failure.reason);
    },
    note,
  });
  wait.reads = hubReadsFor(
    hub,
    { owner, repo, pr },
    { now: () => clock.now(), holds: HubWait.holds, note },
  );
  return wait;
}
