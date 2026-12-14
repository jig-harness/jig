/**
 * The forge's part of an enrolled host's tick, from the hub's copy: the
 * reads `readForge` (`tick-forge.ts`) goes through, answered by the hub
 * instead of the forge where it holds them, so the tick takes the hub's
 * facts apart with the same readers, in the same order, as the forge's
 * (`hub-forge-facts.ts` rebuilds their shapes).
 *
 * The repository's held copy (asked when the tick opened it, `hub-world.ts`)
 * names its open pull requests. They are asked in `read` calls of at most
 * `HUB_READ_TARGETS`. The hub can refresh its active targets at the tighter
 * bound in the same call. The tick checks what it may use at that bound
 * using its own reading of the drive ledger and missing comments.
 *
 * The merges of the follow-up window (`followup-window.ts`: the 7-day
 * look-back, the hub's closed-work retention) and their follow-up markers
 * come from the copy too, where the window starts no earlier than what the
 * copy's merge listing covers (`mergesSince`, the retention's start when the
 * listing was read, or an earlier start a listing of the same merges kept):
 * a window starting before it sends the merges to the forge. The listing is as current as the repository's last
 * read, so a merge it does not name yet is planned once a later read names
 * it, inside the look-back. A listed merge
 * from before the window's start, by the time the listing keeps with it
 * (`recentMergeTimes`), is not asked, since the hub's trimming may have
 * removed it already. The merges are asked in the same round as the open
 * pulls, in parallel with them through a pool of their own. The hub answers
 * merges from the copy alone, saving the host's read-through allowance for
 * open pulls, and each page keeps its own call budget while it waits for a
 * place in the pool. A merge is used only when its copy was confirmed within
 * the `background` bound, which the hub's sweep keeps it inside, and is
 * served as the merged listing gives it (`heldMerge`), with no update time,
 * so markers a tick kept are never paired with it (`merge-reads.ts`). A
 * merges page that fails or is late sends the merges alone to the forge: it
 * holds no later read of the open pulls and leaves the receipt's hub status
 * alone (`hub-tick.ts`). The merges from before
 * the window whose follow-up this host still owes the copy no longer holds:
 * they are listed on the forge, and their markers read there. A window that
 * starts earlier (the first tick after an upgrade looks back to the stage's
 * start), a listing the copy does not hold, a partial listing (`mergesCapped`:
 * more closed pull requests were updated in the retention than the hub's read
 * holds) that starts after the window, or any merge it holds only in part,
 * too large for an answer or outside its bound sends the merges alone to the
 * forge, as without a hub. The merges stay all or nothing: the forge's merged
 * listing is one listing whatever it names, so reading a few merges on their
 * own would save little.
 *
 * Everything is asked before `readForge` runs, so the hub is never asked in
 * the middle of it. An open pull request the copy holds too large for an
 * answer (`oversized`), or holds no copy of inside its bound (absent, or
 * confirmed too long ago because its refresh did not finish inside the call),
 * or holds only in part or out of date (`heldOpenPull`'s `not-held`: a read
 * held at its limits, a check on its head kept without its link, no thread
 * inventory, a mergeability read for an earlier head), is read on its own on the forge,
 * one GraphQL request each, and the others come from the copy; its comments
 * and confirmation time are not used. Past `STALE_ON_FORGE` of those not
 * too large for an answer, the whole repository's forge part goes to the forge, which one
 * repository query reads more cheaply. An answer the hub did not give, one
 * that does not read or one that names another target than the one asked
 * sends the whole forge part to the forge too: the copy is never mixed into
 * an answer it cannot vouch for. The failure is `not-held` for a copy the
 * hub may lack or hold out of date, `malformed` for an answer that does not
 * read or names another target than the one asked; the repository's report
 * names it (`hubNotServed`), and each pull request read on its own. A pull
 * request whose comments the copy does not hold has them listed on the
 * forge, as one with more comments than the repository's query holds.
 *
 * The comments the copy holds become the tick's listings
 * (`TickComments.seed`), as the repository's query's do, so the ledger, the
 * park answers, the claims and the follow-up markers all read them. They are
 * seeded as begun when the copy was confirmed, so a write this tick made
 * since drops them.
 */
import {
  DRIVE_ACTIVITY,
  DRIVE_ACTIVITY_ALL_AUTHORS,
  DRIVE_ACTIVITY_OBSERVED,
} from "../../hub/core/world-operations.ts";
import {
  READ_DEFERRED,
  READ_OVERSIZED,
} from "../../hub/core/host-read-size.ts";
import { log } from "../../shared/log.ts";
import {
  type ParsedLedger,
  parseLedger,
} from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { outboundOf } from "../../shared/outbound/failure.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import { snapshotFromListing } from "../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import { driveMayBeActive } from "../../skills/drive-pr/scripts/lib/state/ledger-activity.ts";
import { PAGE, readOpenPull, type RepositoryRead } from "./forge-batch.ts";
import {
  type LabelRead,
  listedOpen,
  type ListedPr,
  openPullRequests,
} from "./forge.ts";
import { heldRead, type TickBound } from "./sources/bounded.ts";
import {
  type Held,
  heldComments,
  heldMerge,
  heldOpenPull,
  servedFiles,
  servedThreads,
} from "./hub-forge-facts.ts";
import {
  HUB_READ_TARGETS,
  type HubHeld,
  type HubHeldFact,
  type HubReadSlot,
  type HubTick,
} from "./hub-tick.ts";
import {
  type FollowupWindow,
  followupWindow,
  inWindow,
} from "./followup-window.ts";
import { type ForgeReads, listOwed, type MergedRead } from "./tick-forge.ts";
import { type Pool, pool } from "./pool.ts";
import type { RepositoryOutcome, TickReads } from "./tick-reads.ts";
import type { MergedPr } from "./types.ts";
import {
  FRESHNESS_BOUND_MS,
  OPEN_PULLS_FRESHNESS_BOUND_MS,
  type ForgeRequest,
} from "./world-view.ts";

/** A list of pull request numbers as a held fact gives it; null when it does not read. */
function numbers(value: unknown): number[] | null {
  return Array.isArray(value) &&
    value.every(
      (n) => typeof n === "number" && Number.isSafeInteger(n) && n > 0,
    )
    ? (value as number[])
    : null;
}

/**
 * Why the hub did not serve a part of a repository's forge read, as its
 * report names it: the whole forge part, the merges, or one open pull
 * request (`pull`) read on its own on the forge while the rest came from
 * the copy.
 */
export interface HubNotServed {
  part: "forge" | "merges" | "pull" | "tracker";
  code: "not-held" | "malformed";
  reason: string;
  /** The pull request, for the `pull` part. */
  pull?: number;
}

/** The hub session's reads the hub's view asks: `read`, and `unheld` where the session says why. */
export type HubReads = Pick<HubTick, "read"> & Partial<Pick<HubTick, "unheld">>;

interface PullCopies {
  held: Map<number, HubHeld>;
  oversized: number[];
  /** The pull requests the hub holds no copy of inside the bound, with why. */
  unheld: Map<number, string>;
  /** Why the hub answered a held copy stale, for those it says so of. */
  notes: Map<number, string>;
  /** Pull requests named by a `jig send` wake, confirmed at or after the tick began. */
  wakePulls?: ReadonlySet<number>;
}

/**
 * The most open pull requests the copy does not serve (none inside their
 * bound, or one held only in part or out of date) that a repository reads on
 * their own on the forge, the rest from the copy. Each
 * costs one GraphQL request of a few points, so a handful costs less than
 * the repository's whole query and keeps every other pull request on the
 * copy; past that, the repository's query, one request for every open pull
 * request, is cheaper and simpler.
 */
export const STALE_ON_FORGE = 5;

/**
 * The merges one `read` names. A merge's copy holds its conversation and
 * description, and an answer is bounded to 1 MiB, so a page is a fifth of
 * what a read may name.
 */
export const MERGE_READ_TARGETS = 10;

/** Concurrent merge pages across the tick, including continuations. A page
 * that waits for a place in this pool still asks with a full call budget of
 * its own (`hub-tick.ts`). */
export const MERGE_READ_CONCURRENCY = 8;

/**
 * Each of `pulls` as the hub holds it, asked in parallel pages of at most
 * `HUB_READ_TARGETS` (`MERGE_READ_TARGETS` for the merges') within the
 * tick's bound (`hub-tick.ts`), at `notOlderThan` and, for a
 * target the hub refreshes at the tighter bound, `activeNotOlderThan`. The
 * copies the hub defers are asked again in continuation pages, and those too
 * large for an answer on their own are named in `oversized`, those it holds
 * no copy of inside the bound in `unheld`, with why (`HubTick.unheld`).
 * `part` names the merges' pages, whose failure is theirs alone; each of those
 * asks with its own call budget, so a page queued behind the merge pool keeps
 * its full budget. Not held when an answer is missing, malformed when an
 * answer names another target. A page costs one hub request and zero host
 * GraphQL points, continuations included.
 */
async function readPages(
  hub: HubReads,
  repository: string,
  pulls: readonly number[],
  bounds: { notOlderThan: number; activeNotOlderThan?: number },
  part?: "merges",
  bound?: TickBound,
  mergePages?: Pool,
): Promise<Held<PullCopies>> {
  const found: PullCopies = {
    held: new Map(),
    oversized: [],
    unheld: new Map(),
    notes: new Map(),
  };
  // Each part's own reasons: the open pulls' read of a pull request that
  // merged mid-tick never explains a merges page's missing copy.
  const why = (pull: number) => hub.unheld?.(repository, `pull:${pull}`, part);
  // Open pulls can defer a page's worth of single-copy continuations. Let
  // that wave fit in its read window. Merge pages share their own smaller
  // pool with the initial merge reads, leaving room for open pulls.
  const continuations = mergePages ?? pool(HUB_READ_TARGETS);
  async function page(
    batch: number[],
    continuing = false,
  ): Promise<Held<void>> {
    const ask = () =>
      hub.read(
        batch.map((pull) => ({ kind: "pull", repository, pull })),
        bounds.notOlderThan,
        bounds.activeNotOlderThan,
        part,
        bound,
        ...(continuing ? [true] : []),
      );
    const answer = await (continuing || mergePages !== undefined
      ? continuations.run(ask)
      : ask());
    if (answer === null || answer.length !== batch.length)
      return failed(
        "not-held",
        "the hub answered no read of the pull requests",
      );
    const deferred: number[] = [];
    for (const [index, pull] of batch.entries()) {
      const taken = takeSlot(found, deferred, pull, answer[index] ?? null, why);
      if (!taken.ok) return taken;
    }
    if (deferred.length === 0) return ok(undefined);
    if (batch.length === 1)
      return failed("malformed", "the hub deferred a single pull request");
    // Match the observed page size so a series of large copies can be
    // requested concurrently without repeatedly fetching the same copies.
    const size = Math.max(1, batch.length - deferred.length);
    const next: Promise<Held<void>>[] = [];
    for (let at = 0; at < deferred.length; at += size)
      next.push(page(deferred.slice(at, at + size), true));
    return (
      (await Promise.all(next)).find((result) => !result.ok) ?? ok(undefined)
    );
  }
  const batches: Promise<Held<void>>[] = [];
  const first = part === "merges" ? MERGE_READ_TARGETS : HUB_READ_TARGETS;
  for (let at = 0; at < pulls.length; at += first)
    batches.push(page(pulls.slice(at, at + first)));
  for (const result of await Promise.all(batches))
    if (!result.ok) return result;
  return ok(found);
}

/**
 * Keep the hub's answer `target` for `pull` in `found`, or in `deferred` for
 * a copy deferred to another page: a missing copy in `unheld` and a held one
 * in `held`, with the reason `why` gives for either; malformed when it names
 * another target.
 */
function takeSlot(
  found: PullCopies,
  deferred: number[],
  pull: number,
  target: HubReadSlot,
  why: (pull: number) => string | undefined,
): Held<void> {
  if (target === READ_OVERSIZED) found.oversized.push(pull);
  else if (target === READ_DEFERRED) deferred.push(pull);
  else if (target === null)
    found.unheld.set(pull, why(pull) ?? "the hub holds no copy of it");
  else if (target.target !== `pull:${pull}`)
    return failed(
      "malformed",
      `the hub answered ${target.target} for PR #${pull}`,
    );
  else {
    found.held.set(pull, target);
    const note = why(pull);
    if (note !== undefined) found.notes.set(pull, note);
  }
  return ok(undefined);
}

/** Combine two `PullCopies` batches (the background listing and wake-named pull requests). */
function mergePullCopies(
  base: PullCopies,
  extra: PullCopies,
  wakePulls: ReadonlySet<number>,
): PullCopies {
  return {
    held: new Map([...base.held, ...extra.held]),
    oversized: [...base.oversized, ...extra.oversized],
    unheld: new Map([...base.unheld, ...extra.unheld]),
    notes: new Map([...base.notes, ...extra.notes]),
    wakePulls,
  };
}

/**
 * A repository's open pulls, requested in parallel pages within the tick's
 * shared read deadline. Any pull request named in `wakePulls` (from a
 * `jig send` wake) is asked for a confirmation at or after this tick began,
 * whether or not `openPulls` lists it yet: the wake's request follows the
 * send's write, so an older copy may predate it. A page costs one hub request
 * and zero GraphQL points on the host. A missing answer or one that names
 * another target fails this repository's forge part; a missing copy is named
 * in `unheld`.
 */
export async function readHubPulls(
  hub: HubReads,
  repository: string,
  repo: HubHeld,
  now: number,
  wakePulls: readonly number[] = [],
): Promise<Held<PullCopies>> {
  const openPulls = repo.facts.openPulls;
  const pulls = numbers(openPulls?.value);
  if (pulls === null)
    return failed("not-held", "the hub holds no open pull request listing");
  const listingConfirmedAt = openPulls?.confirmedAt;
  if (listingConfirmedAt === null || listingConfirmedAt === undefined)
    return failed(
      "not-held",
      "the hub holds no confirmed open pull request listing",
    );
  if (listingConfirmedAt < now - OPEN_PULLS_FRESHNESS_BOUND_MS)
    return failed(
      "not-held",
      `the hub's open pull request listing was confirmed at ${isoFromMs(listingConfirmedAt)}, outside the bound`,
    );
  const woken = new Set(wakePulls);
  if (woken.size === 0)
    return readPages(hub, repository, pulls, {
      notOlderThan: now - FRESHNESS_BOUND_MS.background,
      activeNotOlderThan: now - FRESHNESS_BOUND_MS.active,
    });
  const listed = pulls.filter((pull) => !woken.has(pull));
  const [background, active] = await Promise.all([
    readPages(hub, repository, listed, {
      notOlderThan: now - FRESHNESS_BOUND_MS.background,
      activeNotOlderThan: now - FRESHNESS_BOUND_MS.active,
    }),
    // The wake's request is recorded after the send's own write, so a copy
    // confirmed before this tick began may predate that write. Ask for one
    // confirmed at or after it; a pull request the hub cannot serve that
    // fresh is named `unheld` and read on its own on the forge.
    readPages(hub, repository, [...woken], {
      notOlderThan: now,
      activeNotOlderThan: now,
    }),
  ]);
  if (!background.ok) return background;
  if (!active.ok) return active;
  return ok(mergePullCopies(background.value, active.value, woken));
}

/**
 * Whether a pull request's drive may run or be armed, by its comments as
 * `login` trusts them: every ledger the observe phase could class `driven`,
 * `silent`, `refused` or `unplaced` over a failed read (`sources/ledgers.ts`),
 * and one whose comments the copy does not hold. Wider than those classes,
 * never narrower.
 */
export function mayBeActive(
  listing: readonly unknown[] | null,
  login: string | null,
): boolean {
  if (listing === null) return true;
  const snapshot = snapshotFromListing(listing, login);
  const parsed = snapshot.canonical?.parsed;
  // Hub comments carry no permission evidence: a ledger whose author is not
  // yet verified still holds the pull request to the active bound when it
  // runs or does not read.
  if (
    snapshot.untrusted.some((comment) =>
      ledgerMayRun(parseLedger(comment.body)),
    )
  )
    return true;
  if (parsed === undefined) return snapshot.malformed.length > 0;
  return ledgerMayRun(parsed);
}

/**
 * Whether a ledger comment may stand for a running drive. A ledger that does
 * not read is an unreadable drive, not evidence that none runs: the observe
 * phase classes a damaged or unknown-version ledger `unplaced` over a failed
 * read. A comment that opens no ledger marker leaves nothing that could run.
 */
function ledgerMayRun(parsed: ParsedLedger | null): boolean {
  return (
    parsed !== null && (parsed.kind !== "ledger" || driveMayBeActive(parsed))
  );
}

/** An idle hub copy can cover a listing the host must read on the forge. */
function heldMayBeActive(
  held: HubHeld,
  listing: readonly unknown[] | null,
  login: string | null,
): boolean {
  if (held.active === true) return true;
  if (listing !== null) return mayBeActive(listing, login);
  const activity = held.facts[DRIVE_ACTIVITY];
  const allAuthors = held.facts[DRIVE_ACTIVITY_ALL_AUTHORS];
  const observed = held.facts[DRIVE_ACTIVITY_OBSERVED];
  // Older hub reads excluded some authors. Require the complete assessment
  // from the same observation before trusting the hub's idle flag.
  return (
    held.active !== false ||
    activity?.value !== false ||
    allAuthors?.value !== true ||
    activity.version === undefined ||
    activity.version !== allAuthors.version ||
    observed?.value !== true ||
    observed.version === undefined ||
    activity.version < observed.version
  );
}

/**
 * The copy of a repository's open pull requests inside their bound, with the
 * comment listings it holds (null for one whose comments it does not), and
 * the pull requests it holds no copy of inside the bound, with why.
 */
interface HeldPulls {
  pulls: Map<number, HubHeld>;
  listings: Map<number, unknown[] | null>;
  stale: Map<number, string>;
}

/** Why `held` is outside its freshness bound at `now`, or null when current. */
function pullBoundViolation(
  confirmedAt: number,
  woken: boolean,
  held: HubHeld,
  listing: readonly unknown[] | null,
  login: string | null,
  now: number,
  activeSince: number,
): string | null {
  if (confirmedAt < now - FRESHNESS_BOUND_MS.background)
    return "outside the bound";
  if (confirmedAt >= activeSince) return null;
  if (woken)
    return "outside the active bound of a pull request named by a wake";
  return heldMayBeActive(held, listing, login)
    ? "outside the active bound of a pull request whose drive may run or be armed"
    : null;
}

/** Check the copies' age at the point of use, using the host's reading of the drive ledgers. */
function heldPulls(
  copies: PullCopies,
  login: string | null,
  now: number,
): HeldPulls {
  const pulls = new Map<number, HubHeld>();
  const listings = new Map<number, unknown[] | null>();
  const stale = new Map(copies.unheld);
  const activeSince = now - FRESHNESS_BOUND_MS.active;
  for (const [pull, held] of copies.held) {
    const confirmedAt = held.confirmedAt ?? 0;
    const listing = heldComments(held);
    const outside = pullBoundViolation(
      confirmedAt,
      copies.wakePulls?.has(pull) === true,
      held,
      listing,
      login,
      now,
      activeSince,
    );
    if (outside !== null)
      stale.set(
        pull,
        copies.notes.get(pull) ??
          `its copy was confirmed at ${isoFromMs(confirmedAt)}, ${outside}`,
      );
    else {
      pulls.set(pull, held);
      listings.set(pull, listing);
    }
  }
  return { pulls, listings, stale };
}

/**
 * The pull requests read on their own on the forge: those too large for an
 * answer, and those the copy does not serve (no copy inside their bound, or
 * one held only in part or out of date), at most `STALE_ON_FORGE` of them;
 * past that, not held, naming the first one's why.
 */
function onTheirOwn(
  copies: PullCopies,
  stale: ReadonlyMap<number, string>,
): Held<number[]> {
  const unheld = [...stale.keys()].sort((a, b) => a - b);
  const [first] = unheld;
  if (first !== undefined && unheld.length > STALE_ON_FORGE)
    return failed(
      "not-held",
      `${unheld.length} open pull requests the hub's copy does not serve, more than ${STALE_ON_FORGE} read on their own; PR #${first}: ${stale.get(first)}`,
    );
  // Keep the reads in pull-number order across concurrent page reads, so the
  // first failed read names the same pull whichever page answered first.
  return ok([...copies.oversized.toSorted((a, b) => a - b), ...unheld]);
}

/**
 * The open pull requests the copy serves, as the repository's query lists
 * them, and the copy without those it holds only in part or out of date
 * (`heldOpenPull`'s `not-held`): those join `stale` with why, to be read on
 * their own on the forge, and leave its pulls and listings, so neither their
 * comments nor their confirmation time is used. Malformed when one does not
 * read: an answer the hub cannot vouch for is never mixed into the read.
 */
function openNodes(
  copy: HeldPulls,
  slug: string,
): Held<{ nodes: Record<string, unknown>[]; copy: HeldPulls }> {
  const nodes: Record<string, unknown>[] = [];
  const pulls = new Map<number, HubHeld>();
  const listings = new Map<number, unknown[] | null>();
  const stale = new Map(copy.stale);
  for (const [pull, held] of copy.pulls) {
    const node = heldOpenPull(held, slug);
    if (node.ok) {
      nodes.push(node.value);
      pulls.set(pull, held);
      listings.set(pull, copy.listings.get(pull) ?? null);
    } else if (node.failure.code === "malformed") return node;
    else stale.set(pull, node.failure.reason);
  }
  return ok({ nodes, copy: { pulls, listings, stale } });
}

/** The repository's query as the copy answers it: its open pull requests, and the comments it holds; the rest listed on their own. */
function heldRepositoryRead(
  copy: HeldPulls,
  open: readonly number[],
  nodes: Record<string, unknown>[],
  request: ForgeRequest,
  now: number,
  fallback: { overflow: number[]; requests: number; cost: number },
): RepositoryRead {
  const comments = new Map<number, unknown[]>();
  const overflow = [...fallback.overflow];
  for (const pull of open) {
    const listing = copy.listings.get(pull) ?? null;
    if (listing === null) overflow.push(pull);
    else comments.set(pull, listing);
  }
  return {
    target: request.repo,
    mode: "full",
    pageSize: PAGE,
    // The configuration is the world view's own read; the forge part reads none.
    config: null,
    open: nodes.sort(
      (a, b) =>
        parseMs(b.createdAt as string) - parseMs(a.createdAt as string) ||
        (b.number as number) - (a.number as number),
    ),
    comments,
    overflow,
    startedAtMs: Math.min(
      now,
      ...[...copy.pulls.values()].map((held) => held.confirmedAt ?? 0),
    ),
    pages: fallback.requests,
    cost: fallback.cost,
    source: "hub",
  };
}

/** The merge times of a held `recentMergeTimes`, one for each of `pulls`; null when they do not read. */
function mergeTimes(
  value: unknown,
  pulls: readonly number[],
): Map<number, number> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const times = new Map<number, number>();
  for (const pull of pulls) {
    const at = (value as Record<string, unknown>)[String(pull)];
    if (typeof at !== "number" || !Number.isSafeInteger(at)) return null;
    times.set(pull, at);
  }
  return times;
}

/**
 * The copy's merge listing with each merge's time, and the earliest merge
 * time it covers (`mergesSince`), all three read together.
 */
function mergeListing(
  repository: HubHeld,
): Held<{ times: Map<number, number>; from: number; capped: boolean }> {
  const { recentMerges, mergesSince, recentMergeTimes, mergesCapped } =
    repository.facts;
  const facts = [recentMerges, mergesSince, recentMergeTimes] as const;
  if (facts.includes(undefined) || recentMerges?.value === null)
    return failed("not-held", "the hub holds no merge listing");
  const unreadable = failed(
    "malformed",
    "the hub's merge listing does not read: its list, times and start disagree",
  );
  if (!readTogether(facts)) return unreadable;
  const [listing, covered, at] = facts;
  // A hub that writes no `mergesCapped` holds no partial listing.
  if (
    mergesCapped !== undefined &&
    (typeof mergesCapped.value !== "boolean" ||
      mergesCapped.confirmedAt !== listing.confirmedAt)
  )
    return unreadable;
  const pulls = numbers(listing.value);
  const times = pulls === null ? null : mergeTimes(at.value, pulls);
  const from = covered.value;
  return times === null || !isEpochMs(from)
    ? unreadable
    : ok({ times, from, capped: mergesCapped?.value === true });
}

/** The latest epoch milliseconds a date holds. */
const MAX_EPOCH_MS = 8.64e15;

const isEpochMs = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= MAX_EPOCH_MS;

/** Whether every one of `facts` is held, all confirmed by the same read. */
function readTogether<T extends ReadonlyArray<HubHeldFact | undefined>>(
  facts: T,
): facts is T & { readonly [K in keyof T]: HubHeldFact } {
  const [first] = facts;
  return (
    first?.confirmedAt != null &&
    facts.every(
      (one) => one !== undefined && one.confirmedAt === first.confirmedAt,
    )
  );
}

/**
 * The merges the copy's listing names merged since `start`, when the
 * window starting there starts inside what it covers. Those merged before
 * are left unasked: the trimming job may have removed them already.
 */
function listedMerges(repository: HubHeld, start: string): Held<number[]> {
  const listing = mergeListing(repository);
  if (!listing.ok) return listing;
  const { times, from, capped } = listing.value;
  const startMs = parseMs(start);
  if (!(startMs >= from))
    return failed(
      "not-held",
      capped
        ? `the hub's merge listing is partial (more closed pull requests were updated in its retention than its read holds) and covers the merges from ${isoFromMs(from)}, after the follow-up window's start ${start}`
        : `the follow-up window starts at ${start}, before the merges the hub lists (from ${isoFromMs(from)})`,
    );
  return ok([...times].filter(([, at]) => at >= startMs).map(([pull]) => pull));
}

/** The merges the copy serves for `request`, with their comment listings (null for one whose comments it does not hold). */
interface HeldMerges {
  merged: MergedPr[];
  pulls: Map<number, HubHeld>;
  listings: Map<number, unknown[] | null>;
}

/**
 * The copies of the merges the copy of `repo` lists merged since the start
 * of `window`, requested in the same round, beside the open pulls and in
 * parallel with them through the tick's merge page pool. The hub serves
 * them from its copy (`copyOnly`) at any age (`notOlderThan` 0), keeping
 * its read-through allowance for open pulls. Each page keeps its own call
 * budget while it waits for a place in the pool. The sweep refreshes merge
 * copies, and `heldMerges` checks their bound before using them.
 */
export async function readHubMerges(
  hub: HubReads,
  repository: string,
  repo: HubHeld,
  window: FollowupWindow,
  bound?: TickBound,
  mergePages = pool(MERGE_READ_CONCURRENCY),
): Promise<Held<Map<number, HubHeld>>> {
  const listed = listedMerges(repo, window.start);
  if (!listed.ok) return listed;
  const copies = await readPages(
    hub,
    repository,
    listed.value,
    { notOlderThan: 0 },
    "merges",
    bound,
    mergePages,
  );
  if (!copies.ok) return copies;
  // Keep the fallback's choice stable across concurrent page reads: the
  // smallest pull number names the missing or oversized merge.
  const large = copies.value.oversized.toSorted((a, b) => a - b)[0];
  const [missing] = [...copies.value.unheld].sort(([a], [b]) => a - b);
  if (missing !== undefined)
    return failed(
      "not-held",
      `the hub holds no copy of merged PR #${missing[0]} inside its bound: ${missing[1]}`,
    );
  return large === undefined
    ? ok(copies.value.held)
    : failed(
        "not-held",
        `the hub's copy of merged PR #${large} is too large for an answer`,
      );
}

/**
 * The pull requests merged since the start of `window`, as the merged
 * listing gives them, from `copies`, the merges' copies `readHubMerges`
 * asked for: not held when one was confirmed outside the `background` bound
 * at `now`.
 */
function heldMerges(
  copies: Map<number, HubHeld>,
  request: ForgeRequest,
  window: FollowupWindow,
  now: number,
): Held<HeldMerges> {
  const merged: MergedPr[] = [];
  const listings = new Map<number, unknown[] | null>();
  // The copies arrive in concurrent page order; check them in pull-number
  // order, so the fallback names the same merge whichever page answered first.
  const ordered = [...copies].sort(([a], [b]) => a - b);
  for (const [pull, held] of ordered) {
    if ((held.confirmedAt ?? 0) < now - FRESHNESS_BOUND_MS.background)
      return failed(
        "not-held",
        `the hub holds no copy of merged PR #${pull} inside its bound`,
      );
    const merge = heldMerge(held, request.labels !== null);
    if (!merge.ok) return merge;
    if (!inWindow(window, merge.value)) continue;
    merged.push(merge.value);
    listings.set(pull, heldComments(held));
  }
  merged.sort((a, b) => a.number - b.number);
  return ok({ merged, pulls: copies, listings });
}

/**
 * Note on `report` and in the log why the copy did not serve the merges: an
 * answer that does not read as a warning, a copy the hub may lack or hold out
 * of date as information.
 */
function mergesNotServed(
  repository: string,
  failure: { code: "not-held" | "malformed"; reason: string },
  report: ForgeRequest["report"],
): void {
  const message =
    "the hub's copy did not serve the merges, so they are listed on the forge";
  const { code, reason } = failure;
  report.hubNotServed ??= [];
  report.hubNotServed.push({ part: "merges", code, reason });
  if (code === "malformed") log.warn(message, { repository, reason });
  else log.info(message, { repository, reason });
}

/** Hold each comment listing of `listings` as the tick's listing of its pull request, begun when its copy was confirmed. */
function seedListings(
  reads: TickReads,
  slug: string,
  listings: ReadonlyMap<number, unknown[] | null>,
  pulls: ReadonlyMap<number, HubHeld>,
): void {
  for (const [pull, listing] of listings)
    if (listing !== null)
      reads.comments.seed(
        slug,
        pull,
        listing,
        pulls.get(pull)?.confirmedAt ?? 0,
      );
}

/**
 * `served`, the window's merges from the copy, with the merges from before
 * the window's start this host still owes a follow-up, which the copy no
 * longer holds: listed on the forge (`listOwed`), their markers read there.
 */
async function withOwed(
  served: readonly MergedPr[],
  slug: string,
  window: FollowupWindow,
  read: MergedRead,
  reads: TickReads,
): Promise<Outcome<MergedPr[], "unreadable">> {
  const owed = await listOwed(reads, slug, window, read);
  if (!owed.ok) return owed;
  return ok([...served, ...owed.value].sort((a, b) => a.number - b.number));
}

/**
 * The merges' reads `readForge` goes through: the copy's merges, and their
 * comments from the listings the copy holds (seeded already), the others
 * read on the forge as the tick's own comment query reads them.
 */
function mergeReads(
  merges: HeldMerges,
  slug: string,
  reads: TickReads,
): Pick<ForgeReads, "merged" | "pullRequestComments"> {
  return {
    merged: (window, read) =>
      withOwed(merges.merged, slug, window, read, reads),
    pullRequestComments: (repo, prs) => {
      const unread = prs.filter(
        (pr) => reads.comments.startedAt(repo, pr) === null,
      );
      if (unread.length > 0) return reads.pullRequestComments(repo, unread);
      return Promise.resolve(
        ok({
          comments: new Map(),
          overflow: [],
          startedAtMs: Math.min(
            currentMs(),
            ...[...merges.pulls.values()].map((held) => held.confirmedAt ?? 0),
          ),
          pages: 0,
          cost: 0,
          source: "hub" as const,
        }),
      );
    },
  };
}

/** The copies `hub-world.ts` requested for one repository in one round: its open pulls, and its window's merges where it reads follow-ups. */
export interface HubCopies {
  pulls: Held<PullCopies>;
  merges: Held<Map<number, HubHeld>> | null;
}

/**
 * The reads `readForge` goes through for `request`, its repository's query
 * answered from the previously requested copies of its open pull requests,
 * and its merges from the copies of the window's merges requested beside
 * them. The tick's own `reads` supply the login, the pool, the listings the
 * copy does not hold, and the merges where the copy does not serve them. A
 * failure says why the hub does not serve the forge part, so the caller can
 * read the forge; a failure of the merges alone sends only the merges there.
 */
export async function hubForgeReads(
  copies: HubCopies,
  request: ForgeRequest,
  reads: TickReads,
  login: string | null,
  now: number,
): Promise<Outcome<ForgeReads, "not-held" | "malformed">> {
  const { pulls } = copies;
  if (!pulls.ok) return pulls;
  const { slug } = request.repo;
  const served = openNodes(heldPulls(pulls.value, login, now), slug);
  if (!served.ok) return served;
  const { nodes, copy } = served.value;
  const own = onTheirOwn(pulls.value, copy.stale);
  if (!own.ok) return own;
  const open = [...copy.pulls.keys()];
  notedOnTheirOwn(slug, pulls.value.oversized, copy.stale, request.report);
  const single = await readOnTheirOwn(slug, own.value, reads);
  if (!single.ok) return single;
  // Counted before the pull requests read on their own join the copy's.
  const threadsHeld = servedThreads(nodes);
  const filesHeld = servedFiles(copy.pulls);
  nodes.push(...single.value.nodes);
  const merges = servedMerges(copies.merges, request, now);
  if (merges !== null && !merges.ok)
    mergesNotServed(slug, merges.failure, request.report);
  seedListings(reads, slug, copy.listings, copy.pulls);
  if (merges?.ok === true)
    seedListings(reads, slug, merges.value.listings, merges.value.pulls);
  const read = heldRepositoryRead(copy, open, nodes, request, now, {
    overflow: single.value.overflow,
    requests: own.value.length,
    cost: single.value.cost,
  });
  return ok({
    repository: () => Promise.resolve(ok(read)),
    pullRequestComments: reads.pullRequestComments,
    comments: reads.comments,
    login: reads.login,
    pool: reads.pool,
    baseHead: reads.baseHead,
    threadsHeld,
    filesHeld,
    ...(reads.bound === undefined ? {} : { bound: reads.bound }),
    ...(merges?.ok === true ? mergeReads(merges.value, slug, reads) : {}),
  });
}

/**
 * Note on `report` and in the log each open pull request the hub's copy
 * does not serve, read on its own on the forge, with why.
 */
function notedOnTheirOwn(
  slug: string,
  oversized: readonly number[],
  stale: ReadonlyMap<number, string>,
  report: ForgeRequest["report"],
): void {
  if (oversized.length === 0 && stale.size === 0) return;
  report.hubNotServed ??= [];
  // Keep each fallback group in pull-number order across concurrent page reads.
  const staleInOrder = [...stale].sort(([a], [b]) => a - b);
  for (const pull of oversized.toSorted((a, b) => a - b))
    report.hubNotServed.push({
      part: "pull",
      code: "not-held",
      reason: "the hub's copy is too large for an answer",
      pull,
    });
  for (const [pull, reason] of staleInOrder)
    report.hubNotServed.push({ part: "pull", code: "not-held", reason, pull });
  log.info(
    "the hub's copy does not serve these pull requests, so each is read on its own on the forge",
    {
      repository: slug,
      reasons: staleInOrder.map(([pull, why]) => `#${pull}: ${why}`).join("; "),
    },
  );
}

/**
 * Each of `pulls` read on its own on the forge (`readOpenPull`, one GraphQL
 * request each, through the tick's pool): its node where it is still open,
 * and in `overflow`, whose comments are listed on their own. One that does
 * not read fails the forge part, which the forge then reads whole.
 */
async function readOnTheirOwn(
  slug: string,
  pulls: readonly number[],
  reads: TickReads,
): Promise<
  Held<{ nodes: Record<string, unknown>[]; overflow: number[]; cost: number }>
> {
  const answers = await Promise.all(
    pulls.map(async (pull) => ({
      pull,
      answer: await reads.pool.run(() => readOpenPull(slug, pull, reads.bound)),
    })),
  );
  let cost = 0;
  const nodes: Record<string, unknown>[] = [];
  const overflow: number[] = [];
  for (const { pull, answer } of answers) {
    if (!answer.ok) {
      log.warn("a pull request read on its own did not read on the forge", {
        repository: slug,
        pull,
        failure: outboundOf(answer.failure)?.code ?? answer.failure.code,
        reason: answer.failure.reason,
      });
      return failed("not-held", answer.failure.reason, answer.failure);
    }
    cost += answer.value.cost;
    if (answer.value.node !== null) {
      nodes.push(answer.value.node);
      overflow.push(pull);
    }
  }
  return ok({ nodes, overflow, cost });
}

/** The pull request's number a repository query's node names, or null when it does not read as one. */
function nodeNumber(node: unknown): number | null {
  if (typeof node !== "object" || node === null) return null;
  const number = (node as { number?: unknown }).number;
  return typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0
    ? number
    : null;
}

/**
 * Each of `pulls` read on its own on the forge (`readOpenPull`, one GraphQL
 * request each), listed or not: a wake follows the write that woke it, so a
 * listing that names the pull request may still carry the copy from before
 * that write, and its presence is no proof the write was observed.
 */
function readWokenPulls(
  reads: Pick<TickReads, "pool" | "bound">,
  slug: string,
  pulls: readonly number[],
): Promise<
  Array<{ pull: number; answer: Awaited<ReturnType<typeof readOpenPull>> }>
> {
  return Promise.all(
    pulls.map(async (pull) => ({
      pull,
      answer: await reads.pool.run(() => readOpenPull(slug, pull, reads.bound)),
    })),
  );
}

/** Note a wake-named pull request the forge did not answer; the listing it was to join is reported unreadable. */
function warnUnreadWoken(
  slug: string,
  pull: number,
  failure: { code: string; reason: string },
  outbound?: string,
): void {
  log.warn("a pull request named by a wake did not read on the forge", {
    repository: slug,
    pull,
    failure: outbound ?? failure.code,
    reason: failure.reason,
  });
}

/**
 * The nodes of `pulls` as the forge answers each read on its own: its node
 * where it still shows the pull request open, `null` where it does not. A
 * pull request the forge does not answer makes the listing unreadable rather
 * than silently absent: a listing that carries one it was asked to read from
 * a copy that may predate the wake is not a complete one, and no caller may
 * take it as one.
 */
async function wokenNodes(
  reads: TickReads,
  slug: string,
  pulls: readonly number[],
): Promise<
  Outcome<
    Array<{ pull: number; node: Record<string, unknown> | null }>,
    "unreadable"
  >
> {
  const answers = await readWokenPulls(reads, slug, pulls);
  const nodes: Array<{ pull: number; node: Record<string, unknown> | null }> =
    [];
  for (const { pull, answer } of answers) {
    if (!answer.ok) {
      warnUnreadWoken(
        slug,
        pull,
        answer.failure,
        outboundOf(answer.failure)?.code,
      );
      return failed(
        "unreadable",
        `the pull request PR #${pull} named by a wake did not read on the forge: ${answer.failure.reason}`,
      );
    }
    nodes.push({ pull, node: answer.value.node });
  }
  return ok(nodes);
}

/**
 * The open listing read on the forge, with each of `pulls` read on its own
 * and taking the place of any copy the listing carries: a listed version may
 * predate the write the wake follows, and one the forge no longer shows open
 * is left out.
 */
async function listWokenPulls(
  reads: TickReads,
  slug: string,
  pulls: readonly number[],
  read: LabelRead,
): Promise<Outcome<ListedPr[], "unreadable">> {
  const base = await reads.pool.run(() =>
    heldRead(reads.bound, "the pull requests were listed", () =>
      openPullRequests(slug, read),
    ),
  );
  if (!base.ok) return base;
  const woken = await wokenNodes(reads, slug, pulls);
  if (!woken.ok) return woken;
  const fresh = new Map(woken.value.map(({ pull, node }) => [pull, node]));
  const open = base.value.filter((listed) => !fresh.has(listed.number));
  for (const { pull, node } of woken.value) {
    if (node === null) continue;
    const parsed = listedOpen([node], read);
    if (!parsed.ok) {
      warnUnreadWoken(slug, pull, parsed.failure);
      return failed(
        "unreadable",
        `the pull request PR #${pull} named by a wake did not read on the forge: ${parsed.failure.reason}`,
      );
    }
    open.push(...parsed.value);
  }
  return ok(open);
}

/**
 * `reads` with each of `pulls` read on the forge on its own and taking the
 * place of a listed copy in the repository query's listing and in the listing
 * read on its own when that query failed: a wake follows the write that woke
 * it, and a listing that names the pull request may still predate that write.
 * A pull request the forge no longer shows open is left out, and one it does
 * not answer makes that listing unreadable, so no caller acts on a listing
 * that silently lost a wake.
 */
export function withWokenPulls(
  reads: TickReads,
  slug: string,
  pulls: readonly number[],
): TickReads & Pick<ForgeReads, "openPulls"> {
  if (pulls.length === 0) return reads;
  let merged: Promise<RepositoryOutcome> | null = null;
  const merge = async (path: string): Promise<RepositoryOutcome> => {
    const base = await reads.repository(path);
    if (!base.ok) return base;
    const woken = await wokenNodes(reads, slug, pulls);
    if (!woken.ok) return woken;
    const fresh = new Map(woken.value.map(({ pull, node }) => [pull, node]));
    const open = base.value.open.filter((node) => {
      const number = nodeNumber(node);
      return number === null || !fresh.has(number);
    });
    for (const node of fresh.values()) if (node !== null) open.push(node);
    return ok({ ...base.value, open });
  };
  return {
    ...reads,
    repository: (path) => {
      merged ??= merge(path);
      return merged;
    },
    openPulls: (asked, read) => listWokenPulls(reads, asked, pulls, read),
  };
}

/** The merges `request` reads, from `copies` when they were requested; null where it reads none. */
function servedMerges(
  copies: Held<Map<number, HubHeld>> | null,
  request: ForgeRequest,
  now: number,
): Held<HeldMerges> | null {
  const since = request.report.followupSince;
  if (request.section.followupCommand === null || since === null) return null;
  if (copies === null)
    return failed("not-held", "the hub's copies of the merges were not asked");
  if (!copies.ok) return copies;
  const window = followupWindow(request.repo.slug, since, request.nowMs);
  return heldMerges(copies.value, request, window, now);
}
