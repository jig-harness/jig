/**
 * The claim marker as the claim's token across hosts
 * (`do_item.claim_marker`). The claim lock (`claim-lock.ts`) serializes the
 * claims of one machine; two hosts serving one person, or picking from one
 * pool, claim the same item with the same identity, so their tracker writes
 * are identical and the claim's re-read cannot tell them apart. The marker
 * can: each claim posts its own, and of the markers on one item the earliest
 * that still holds wins.
 *
 * A claim posts its marker before it writes the item's assignee or state,
 * and reads the item's markers back. When an earlier holding marker is there
 * it withdraws its own and refuses, with nothing written to the item; when
 * its own post or read-back fails it refuses the same way. After the claim
 * writes, it reads the markers again.
 *
 * Every attempt records how it ended in an outcome record beside its marker
 * (`claim-marker.ts`): `claimed` once it holds the item, `released` before it
 * withdraws its marker on a refusal or a stand-down, `unresolved` when it
 * stood down without knowing who holds the item. A marker whose attempt
 * recorded `released` or `unresolved` holds nothing, even while a lagging
 * listing still shows it.
 *
 * Recovery after the write. A claim whose re-read after the write shows an
 * earlier holding marker, or no longer shows its own, has already assigned
 * and started the item, with writes no other attempt of the same identity
 * can tell from its own. It never undoes them: they may be a successful
 * worker's, and a person's or another actor's later change to the item is
 * never touched. Instead it settles which attempt owns the item, from the
 * outcome records alone, reading again for a bounded time:
 *
 * - an earlier attempt recorded `claimed`: that attempt is the worker, and
 *   this one releases its marker and stands down (`held`);
 * - its own marker still lists, and every earlier attempt it saw recorded
 *   `released` or `unresolved`: none holds the item, so this attempt does,
 *   and records `claimed` (`reclaimed`);
 * - otherwise, when the reads run out, or one fails: the evidence cannot
 *   establish ownership, so it stands down `unresolved`, records that, and
 *   leaves the item as it is for a person.
 *
 * Ownership is never inferred from a marker's absence: a marker that
 * vanished without an outcome may be a crashed attempt's or one a person
 * removed, so it keeps the question open until the reads run out. The same
 * holds for this attempt's own marker: a listing that no longer shows it may
 * miss an earlier one too, so it never reclaims until its own lists again.
 * While it is gone, a marker of the same time may be earlier and keeps the
 * question open. A marker listed after this attempt's own keeps it open too:
 * its attempt may have read itself the earliest and recorded `claimed` in a
 * comment this listing does not show yet. Two attempts whose markers carry
 * the same time can each wait on the other that way; the one listed later
 * breaks the tie half a recovery deadline after its marker's post answered,
 * by its own host's clock (the tracker's clock and a host's may differ, so the two
 * are never compared), standing down `unresolved`. The one listed first
 * keeps reading through the whole recovery deadline, which covers a marker
 * post's tracker write bound plus that half deadline. Past that deadline it
 * goes on reading while every attempt it still waits on is listed after its
 * own marker: each of those reads this one as earlier, so it ends by
 * recording an outcome (`claimed` once it sees this one released, or
 * `unresolved` when it yields or its own reads run out), however late its
 * marker post and that record land. An attempt that crashed before recording
 * ends that wait when this one's own marker lapses, `CLAIM_LAPSE_MS` after
 * its post was sent: from then on the marker no longer refuses a new claim of
 * the item, whose writes nobody can tell from this one's, so no recovery
 * reclaims past it, nor so close to it that its `claimed` record could still
 * be on its way then.
 *
 * A claim's own writes can outlast its marker too, when its host was
 * suspended meanwhile. A person may have reset the item and a new claim taken
 * it by then, so once the marker has lapsed, a marker listed after it that
 * still holds starts the same recovery, which can end only `held` or
 * `unresolved`. With no such marker the claim still records `claimed`, so the
 * item it started keeps its worker.
 *
 * An attempt's first recorded outcome is the one that counts.
 *
 * "Earliest" is the tracker's own order of an item's comments
 * (`issueComments`), which every reader lists alike; only trusted comments
 * count, as for every marker the tracker holds. A marker is live while it was
 * posted within `CLAIM_LAPSE_MS` before this claim's own, by the tracker's
 * clock, so the marker of a claim made long ago, or one a crashed claim never
 * withdrew, holds the item for that long at most.
 *
 * What this cannot close: the tracker offers no conditional create for a
 * comment, and a listing can lag behind a post. Two claims whose read-backs
 * each lag past the other's marker both read themselves the earliest; the
 * re-read after the write narrows that window to the claims' own length,
 * and the earlier marker still wins at the first read that lists both.
 */
import { randomUUID } from "node:crypto";
import { type Clock, systemClock } from "../../../../../plugin/shared/clock.ts";
import { launchOf } from "../../../../../plugin/shared/launched-session.ts";
import { markerOverride, type BlockerOverride } from "./blocker-override.ts";
import { claimStillStands, type ClaimResult } from "./claim.ts";
import type { PickupObservation } from "./pickup-holder.ts";
import {
  type ClaimMarkerFacts,
  type ClaimOutcome,
  claimBranch,
  claimMarkerBody,
  claimOutcomeBody,
  isTerminalClaimOutcome,
  readClaimMarker,
  readClaimOutcome,
} from "./claim-marker.ts";
import type { Tracker } from "../../../../../plugin/shared/tracker/port.ts";
import { isoFromMs, parseMs } from "../../../../../plugin/shared/time.ts";

/**
 * How long a marker holds the item against a later claim. A claim takes
 * seconds, so a marker older than this is a claim long settled (its item is
 * then in progress, which the claim refuses on its own) or one a crashed
 * claim never withdrew, which should not hold the item for longer.
 */
export const CLAIM_LAPSE_MS = 10 * 60_000;
/** How often, and how long apart, a read-back reads again while it does not show the claim's own marker. */
const READ_BACKS = 3;
const READ_BACK_DELAY_MS = 2_000;
/**
 * The longest recovery reads for, by the clock. It must outlast a
 * later-listed attempt of a same-time tie: its marker's post can answer one
 * tracker write deadline (30 seconds on every adapter) after the marker was
 * created, and it then waits `YIELD_GRACE_MS`, half of this deadline. Half
 * the deadline is longer than that answer bound, so the two fit inside it.
 * The earlier-listed attempt, which that yield hands the item to, must still
 * be reading then, so `RECOVERY_READS` spans this whole deadline. A read in
 * flight is not cancelled (the tracker port takes no signal), so a slow read
 * can finish past it; such a read, like a sleep or a revalidation that ends
 * past the bound, settles nothing.
 */
export const RECOVERY_DEADLINE_MS = 90_000;
const RECOVERY_DELAY_MS = 3_000;
/**
 * How often, and how long apart, a claim that stood down after its write
 * reads the outcome records again before it calls its ownership unresolved:
 * long enough for an earlier attempt, which takes seconds, to record how it
 * ended, and enough reads to span `RECOVERY_DEADLINE_MS`, so a tied peer's
 * yield cannot land after they stop. Reads awaiting attempts listed after
 * this one's own marker go on past it, until that marker lapses.
 */
export const RECOVERY_READS = RECOVERY_DEADLINE_MS / RECOVERY_DELAY_MS;
/** One tracker write deadline, on every adapter: how long an outcome record can take to land. */
const OUTCOME_WRITE_MS = 30_000;
/**
 * How long, after its marker's post answered, the later-listed attempt of a
 * same-time tie keeps reading before it yields to the earlier-listed one.
 */
const YIELD_GRACE_MS = RECOVERY_DEADLINE_MS / 2;

export type TokenTracker = Pick<
  Tracker,
  "issueComments" | "postComment" | "deleteComment"
>;

/** What the marker names, beside the time and the attempt this module fills in. */
export type MarkerFacts = Pick<
  ClaimMarkerFacts,
  "session" | "branch" | "claimant" | "override" | "holder"
>;

/** What the claim's JSON says of the marker. */
export type MarkerReport =
  | { posted: true; confirmed: true }
  | {
      posted: true;
      /** The read after the write failed: the read before it, which this claim won, stands. */
      confirmed: false;
      reason: string;
    };

/**
 * How a claim that met another's marker, or lost its own, after its write
 * settled who owns the item: `reclaimed`, this attempt (it is claimed);
 * `held`, another attempt that recorded `claimed`; `unresolved`, nobody
 * the evidence names, left for a person.
 */
export type Recovery = "reclaimed" | "held" | "unresolved";

export type TokenResult = ClaimResult & {
  marker?: MarkerReport;
  recovery?: Recovery;
};

interface Marker {
  id: string | undefined;
  /** The attempt it stands for; for a marker that names none, its comment id, which no outcome ever names. */
  attempt: string;
  createdAt: number;
  session: string;
}

/** One listing of the item's trusted claim markers and outcome records. */
interface View {
  markers: Marker[];
  outcomes: Map<string, ClaimOutcome>;
}

/** The trusted claim markers on the item, in the tracker's order, and each attempt's first outcome. */
async function view(tracker: TokenTracker, key: string): Promise<View> {
  const { comments } = await tracker.issueComments(key);
  const markers: Marker[] = [];
  const outcomes = new Map<string, ClaimOutcome>();
  for (const c of comments) {
    if (!c.trusted) continue;
    const outcome = readClaimOutcome(c.body);
    if (outcome !== null) {
      if (!outcomes.has(outcome.attempt))
        outcomes.set(outcome.attempt, outcome.outcome);
      continue;
    }
    const read = readClaimMarker(c.body);
    if (read !== null)
      markers.push({
        id: c.id,
        attempt: read.attempt ?? `comment:${c.id ?? markers.length}`,
        createdAt: parseMs(c.createdAt),
        session: read.session,
      });
  }
  return { markers, outcomes };
}

/** An attempt that recorded it holds nothing. */
const released = (v: View, attempt: string) => {
  const o = v.outcomes.get(attempt);
  return o !== undefined && isTerminalClaimOutcome(o);
};

/** The live markers before `attempt`'s own that still hold; empty when it is the earliest. */
function earlier(v: View, attempt: string): Marker[] | "missing" {
  const at = v.markers.findIndex((m) => m.attempt === attempt);
  if (at < 0) return "missing";
  const since = (v.markers[at] as Marker).createdAt - CLAIM_LAPSE_MS;
  return v.markers
    .slice(0, at)
    .filter((m) => m.createdAt >= since && !released(v, m.attempt));
}

/**
 * The markers listed after `attempt`'s own that still hold or, with its own
 * gone, those posted after it, by the time its marker carried when it was
 * last seen. Whether one has lapsed in turn is not asked: its attempt may
 * have recorded `claimed` first.
 */
function laterHolding(v: View, attempt: string, ownAt: number): Marker[] {
  const at = v.markers.findIndex((m) => m.attempt === attempt);
  return (
    at < 0
      ? v.markers.filter((m) => m.createdAt > ownAt)
      : v.markers.slice(at + 1)
  ).filter((m) => !released(v, m.attempt));
}

/**
 * With `attempt`'s own marker gone from the listing, the live markers that
 * still hold and may have been posted before it, by the time its marker
 * carried when it was last seen; one of the same time may be earlier.
 */
function postedBefore(v: View, attempt: string, ownAt: number): Marker[] {
  return v.markers.filter(
    (m) =>
      m.attempt !== attempt &&
      m.createdAt <= ownAt &&
      m.createdAt >= ownAt - CLAIM_LAPSE_MS &&
      !released(v, m.attempt),
  );
}

const reasonOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * Take the item's token, run `claim`, and confirm the token afterwards. The
 * claim's own result passes through, beside the marker's report, unless the
 * token refuses it first or stands it down after.
 */
export async function claimWithMarker(
  tracker: TokenTracker,
  key: string,
  facts: MarkerFacts,
  claim: () => Promise<ClaimResult>,
  clock: Clock = systemClock,
  /**
   * A read-only check, run before a recovered claim is recorded, that the
   * item is still the claim's to hold; it returns why not, or `null`.
   */
  revalidate?: (claimed: ClaimResult) => Promise<string | null>,
): Promise<TokenResult> {
  const attempt = randomUUID();
  const refused = (reason: string): ClaimResult => ({
    outcome: "refused",
    issue: key,
    why: "marker",
    reason,
  });
  /** Record how this attempt ended (the reason goes to stderr, not to the item); a failure is reported, and the claim's result stands. */
  const record = async (outcome: ClaimOutcome, reason?: string) => {
    if (reason !== undefined) console.error(`claim ${outcome}: ${reason}`);
    try {
      await tracker.postComment(
        key,
        claimOutcomeBody({
          attempt,
          outcome,
          at: isoFromMs(clock.now()),
        }),
      );
    } catch (error) {
      console.error(
        `the claim outcome (${outcome}) on ${key} was not recorded: ${reasonOf(error)}`,
      );
    }
  };
  /** Record how this attempt ended, then delete its own marker, if it is there; a failure leaves it to lapse. */
  const withdraw = async (
    reason: string,
    seen?: View,
    outcome: ClaimOutcome = "released",
  ) => {
    await record(outcome, reason);
    if (outcome === "unresolved") return;
    try {
      const own = (seen ?? (await view(tracker, key))).markers.find(
        (m) => m.attempt === attempt,
      );
      if (own?.id !== undefined) await tracker.deleteComment(key, own.id);
    } catch (error) {
      console.error(
        `the claim marker on ${key} was not withdrawn, and lapses in ${CLAIM_LAPSE_MS / 60_000} minutes: ${reasonOf(error)}`,
      );
    }
  };

  // When this attempt's marker stops holding the item against a new claim, by
  // this host's own clock: the tracker created it no earlier than the post
  // was sent, so it still holds at every moment before this one.
  const lapsesAt = clock.now() + CLAIM_LAPSE_MS;
  try {
    await tracker.postComment(
      key,
      claimMarkerBody({
        ...facts,
        attempt,
        at: isoFromMs(clock.now()),
      }),
    );
  } catch (error) {
    // The post may have landed although its answer was lost.
    const reason = `the claim marker could not be posted on ${key}, so the claim was not made: ${reasonOf(error)}`;
    await withdraw(reason);
    return refused(reason);
  }
  // When the post answered, by this host's own clock, so never before the
  // tracker created the marker: a tie breaks on time elapsed since then,
  // never on the tracker's clock against this one.
  const postedAt = clock.now();

  let first: View = { markers: [], outcomes: new Map() };
  let found: Marker[] | "missing" = "missing";
  try {
    for (let read = 1; ; read++) {
      first = await view(tracker, key);
      found = earlier(first, attempt);
      if (found !== "missing" || read >= READ_BACKS) break;
      await clock.sleep(READ_BACK_DELAY_MS);
    }
  } catch (error) {
    const reason = `the claim marker on ${key} could not be read back, so the claim was not made: ${reasonOf(error)}`;
    await withdraw(reason);
    return refused(reason);
  }
  if (found === "missing") {
    const reason = `the claim marker posted on ${key} did not show among its trusted comments when it was read back, so the claim was not made`;
    await withdraw(reason);
    return refused(reason);
  }
  if (found.length > 0) {
    const reason = `another claim's marker on ${key} is earlier: another session holds it`;
    await withdraw(reason, first);
    return refused(reason);
  }

  let result: ClaimResult;
  try {
    result = await claim();
  } catch (error) {
    // A transport failure can follow a tracker write. Keep the marker and
    // record the ambiguity so a retry cannot mistake its pre-write marker for
    // proof that this launch owns an independently-started item.
    await withdraw(
      `the claim may have landed: ${reasonOf(error)}`,
      undefined,
      "unresolved",
    );
    throw error;
  }
  if (result.outcome !== "claimed") {
    await withdraw(result.reason);
    return result;
  }

  let after: View;
  try {
    after = await view(tracker, key);
  } catch (error) {
    await record("claimed");
    return {
      ...result,
      marker: { posted: true, confirmed: false, reason: reasonOf(error) },
    };
  }
  // The read before the write listed this attempt's own marker, or it refused.
  const ownAt = (first.markers.find((m) => m.attempt === attempt) as Marker)
    .createdAt;
  const now = earlier(after, attempt);
  // The earlier markers `after` lists or, with its own gone, those that may precede it.
  const before = now === "missing" ? postedBefore(after, attempt, ownAt) : now;
  // Past its lapse this attempt's marker no longer refused a new claim, so
  // the markers after it are in question too. A release the first listing
  // showed counts, though this one may lag.
  const later =
    clock.now() >= lapsesAt
      ? laterHolding(after, attempt, ownAt).filter(
          (m) => !released(first, m.attempt),
        )
      : [];
  if (now !== "missing" && before.length === 0 && later.length === 0) {
    await record("claimed");
    return { ...result, marker: { posted: true, confirmed: true } };
  }
  return recover([...before, ...later].map((m) => m.attempt));

  /**
   * Settle who owns the item this attempt has written, from the outcome
   * records of the other attempts it saw (`open`); never by writing the
   * item. The two listings already read (`first`, then `after`) count as
   * observations: the first of them that triggered recovery is evaluated
   * before another listing is requested.
   */
  async function recover(seen: string[]): Promise<TokenResult> {
    const open = new Set(seen);
    let failure: string | null = null;
    let last: View | undefined;
    // The first outcome each attempt was seen to record, kept across reads.
    const outcomes = new Map<string, ClaimOutcome>();
    for (const v of [first, after]) remember(outcomes, v);
    const startedAt = clock.now();
    let window = recoveryWindow(startedAt, lapsesAt, false);
    // Read 0 is the listing the claim already holds: `after`. The window in
    // force ends the reads, by the clock (`nextListing`) and by their count.
    for (let read = 0; read <= window.reads; read++) {
      const listing = read === 0 ? after : await nextListing(window);
      if (typeof listing === "string") {
        failure = listing;
        break;
      }
      remember(outcomes, listing);
      last = { markers: listing.markers, outcomes: new Map(outcomes) };
      const settled = settle(last, attempt, ownAt, open);
      if (settled === "held") {
        const reason = `another claim whose marker is on ${key} recorded that it holds the item; this one stands down`;
        await withdraw(reason, last);
        return { outcome: "stood_down", issue: key, reason, recovery: "held" };
      }
      if (settled === "reclaimed") return reclaim(last, window);
      window = recoveryWindow(startedAt, lapsesAt, settled === "await");
      if (settled === "yield" && clock.now() - postedAt >= YIELD_GRACE_MS)
        return standDownUnresolved(
          `${key} was assigned and started, but a claim listed before this one, whose marker carries the same time or later, recorded no outcome; this one stands down so that one can hold it, and a person must check it if it does not`,
          last,
        );
    }
    const why =
      failure !== null
        ? `its claim markers could not be read again (${failure})`
        : "an earlier claim's marker on it recorded no outcome, or this claim's own marker is gone";
    return standDownUnresolved(
      `${key} was assigned and started, but who holds it cannot be established: ${why}; a person must check it`,
      last,
    );
  }

  async function standDownUnresolved(
    reason: string,
    seen: View | undefined,
  ): Promise<TokenResult> {
    await withdraw(reason, seen, "unresolved");
    return {
      outcome: "stood_down",
      issue: key,
      reason,
      recovery: "unresolved",
    };
  }

  /**
   * The next recovery listing after a pause, or why there is none: the
   * deadline passed before or after the pause, or the read failed or ended
   * past it (such a listing settles nothing).
   */
  async function nextListing({
    until,
    ranOut,
  }: RecoveryWindow): Promise<View | string> {
    if (clock.now() >= until) return ranOut;
    await clock.sleep(RECOVERY_DELAY_MS);
    if (clock.now() >= until) return ranOut;
    try {
      const listing = await view(tracker, key);
      return clock.now() >= until ? ranOut : listing;
    } catch (error) {
      return reasonOf(error);
    }
  }

  /**
   * Every earlier attempt released: confirm the item is still the claim's,
   * inside the deadline and with time left to record it before this
   * attempt's own marker lapses, then record it.
   */
  async function reclaim(
    last: View,
    { until, ranOut }: RecoveryWindow,
  ): Promise<TokenResult> {
    const changed =
      (await revalidate?.(result).catch(
        (error: unknown) =>
          `${key} could not be read again to confirm the claim: ${reasonOf(error)}`,
      )) ??
      (clock.now() >= until
        ? ranOut
        : clock.now() >= lapsesAt - OUTCOME_WRITE_MS
          ? "this claim's own marker could lapse before its outcome is recorded"
          : null);
    if (changed)
      return standDownUnresolved(
        `${key} changed while the claim settled, so it is not started here: ${changed}`,
        last,
      );
    await record("claimed");
    return {
      ...result,
      marker: { posted: true, confirmed: true },
      recovery: "reclaimed",
    };
  }
}

/** How long one recovery may still read, and what it says when it ran out. */
interface RecoveryWindow {
  until: number;
  reads: number;
  ranOut: string;
}

/**
 * The window in force: the recovery deadline or, while every attempt still
 * open is listed after this one's own marker (`awaitsLater`), until its
 * outcome record lands. Either ends when this attempt's own marker lapses.
 */
function recoveryWindow(
  startedAt: number,
  lapsesAt: number,
  awaitsLater: boolean,
): RecoveryWindow {
  const deadline = startedAt + RECOVERY_DEADLINE_MS;
  return awaitsLater || lapsesAt < deadline
    ? {
        until: lapsesAt,
        reads: CLAIM_LAPSE_MS / RECOVERY_DELAY_MS,
        ranOut: "recovery ran until this claim's own marker lapsed",
      }
    : {
        until: deadline,
        reads: RECOVERY_READS,
        ranOut: `recovery ran past ${RECOVERY_DEADLINE_MS / 1000} seconds`,
      };
}

/** Keep the first outcome each attempt is seen to record. */
function remember(outcomes: Map<string, ClaimOutcome>, v: View): void {
  for (const [a, o] of v.outcomes) if (!outcomes.has(a)) outcomes.set(a, o);
}

/**
 * One recovery read: add the earlier holding attempts `v` lists to `open`,
 * drop those that recorded a release, and say whether one recorded its
 * claim (`held`), none is left while this attempt's own marker lists
 * (`reclaimed`), or the question stays open. It stays open as `yield` when
 * an attempt still in `open` is listed before this one's own marker with a
 * time no earlier than it, so that attempt may be waiting on this one; as
 * `await` when every attempt still in `open` is listed after it, so each
 * reads this one as earlier and ends by recording an outcome.
 */
function settle(
  v: View,
  attempt: string,
  ownAt: number,
  open: Set<string>,
): "held" | "reclaimed" | "yield" | "await" | "open" {
  const listed = earlier(v, attempt);
  const lostOwn = listed === "missing";
  for (const m of lostOwn ? postedBefore(v, attempt, ownAt) : listed)
    open.add(m.attempt);
  if ([...open].some((a) => v.outcomes.get(a) === "claimed")) return "held";
  for (const a of [...open]) if (released(v, a)) open.delete(a);
  if (lostOwn) return "open";
  if (open.size === 0) return "reclaimed";
  const own = v.markers.findIndex((m) => m.attempt === attempt);
  const at = (v.markers[own] as Marker).createdAt;
  const before = v.markers.slice(0, own);
  if (before.some((m) => open.has(m.attempt) && m.createdAt >= at))
    return "yield";
  const later = new Set(v.markers.slice(own + 1).map((m) => m.attempt));
  return [...open].every((a) => later.has(a)) ? "await" : "open";
}

/** Run a tracker claim with the repository's marker and verify the resulting ownership. */
export async function claimWithMarkerFor(
  tracker: Tracker,
  root: string,
  key: string,
  override: BlockerOverride | null,
  observed: PickupObservation | null,
  body: () => Promise<ClaimResult>,
) {
  // The marker names who the item will be assigned to, before it is.
  const claimant = (await tracker.viewer()).name;
  return claimWithMarker(
    tracker,
    key,
    {
      session: launchOf() ?? observed?.session ?? "unknown",
      ...(observed === null ? {} : { holder: observed.holder }),
      branch: await claimBranch(root),
      claimant,
      ...markerOverride(override),
    },
    body,
    undefined,
    (claimed) => claimStillStands(tracker, key, claimed),
  );
}
