/**
 * The forge's part of an enrolled host's tick, from the hub's copy: the
 * reads `readForge` (`tick-forge.ts`) goes through, answered by the hub
 * instead of the forge where it holds them, so the tick takes the hub's
 * facts apart with the same readers, in the same order, as the forge's
 * (`hub-forge-facts.ts` rebuilds their shapes).
 *
 * The repository's held copy (asked when the tick opened it, `hub-world.ts`)
 * names its open pull requests. Each is asked in `read` calls of at most
 * `HUB_READ_TARGETS`, confirmed within the `background` bound. One whose
 * drive may run or be armed (its ledger says its driver runs, or another
 * instance holds it, or the copy holds none of its comments to tell) is
 * `active`: it is asked again within the 10-minute bound unless its copy
 * already is.
 *
 * The merges of the follow-up window (`followup-window.ts`: the 7-day
 * look-back, the hub's closed-work retention) and their follow-up markers
 * come from the copy too, where the window starts no earlier than what the
 * copy's merge listing covers (`mergesSince`, the retention's start when the
 * listing was read), which a window that looks back 7 days always does:
 * every merge the forge's listing would give is then in it. A listed merge
 * from before the window's start, by the time the listing keeps with it
 * (`recentMergeTimes`), is not asked, since the hub's trimming may have
 * removed it already. Each merge asked is asked within the `background`
 * bound, which the hub's sweep keeps it inside, and served as the merged
 * listing gives it (`heldMerge`), with no update time, so markers a tick
 * kept are never paired with it (`merge-reads.ts`). The merges from before
 * the window whose follow-up this host still owes the copy no longer holds:
 * they are listed on the forge, and their markers read there. A window that
 * starts earlier (the first tick after an upgrade looks back to the stage's
 * start), a listing the copy does not hold, or any merge it holds only in
 * part sends the merges alone to the forge, as without a hub.
 *
 * Everything is asked before `readForge` runs, so the hub is never asked in
 * the middle of it. Any open pull request the hub does not answer, or
 * answers without a copy inside its bound, or holds only in part or out of
 * date, sends the whole repository's forge part to the forge: the copy is
 * never mixed into a partial answer. Why is the answer's failure: `not-held`
 * for a copy the hub may lack or hold out of date, `malformed` for an
 * answer that does not read or names another target than the one asked. A
 * pull request whose comments the copy does not hold has them listed on the
 * forge, as one with more comments than the repository's query holds.
 *
 * The comments the copy holds become the tick's listings
 * (`TickComments.seed`), as the repository's query's do, so the ledger, the
 * park answers, the claims and the follow-up markers all read them. They are
 * seeded as begun when the copy was confirmed, so a write this tick made
 * since drops them.
 */
import { log } from "../../shared/log.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import { snapshotFromListing } from "../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { PAGE, type RepositoryRead } from "./forge-batch.ts";
import { mergedSince } from "./forge.ts";
import { heldRead } from "./sources/bounded.ts";
import {
  type Held,
  heldComments,
  heldMerge,
  heldOpenPull,
} from "./hub-forge-facts.ts";
import {
  HUB_READ_TARGETS,
  type HubHeld,
  type HubHeldFact,
  type HubTick,
} from "./hub-tick.ts";
import {
  type FollowupWindow,
  followupWindow,
  inWindow,
} from "./followup-window.ts";
import type { ForgeReads, MergedRead } from "./tick-forge.ts";
import type { TickReads } from "./tick-reads.ts";
import type { MergedPr } from "./types.ts";
import { FRESHNESS_BOUND_MS, type ForgeRequest } from "./world-view.ts";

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
 * Each of `pulls` as the hub holds it, confirmed no earlier than
 * `notOlderThan`, asked of `hub` one `read` at a time; not held when any is
 * not, malformed when an answer names another target.
 */
async function readPulls(
  hub: Pick<HubTick, "read">,
  repository: string,
  pulls: readonly number[],
  notOlderThan: number,
): Promise<Held<Map<number, HubHeld>>> {
  const held = new Map<number, HubHeld>();
  for (let at = 0; at < pulls.length; at += HUB_READ_TARGETS) {
    const batch = pulls.slice(at, at + HUB_READ_TARGETS);
    const answer = await hub.read(
      batch.map((pull) => ({ kind: "pull" as const, repository, pull })),
      notOlderThan,
    );
    if (answer === null)
      return failed(
        "not-held",
        "the hub answered no read of the pull requests",
      );
    for (const [index, pull] of batch.entries()) {
      const target = answer[index] ?? null;
      if (target === null)
        return failed(
          "not-held",
          `the hub holds no copy of PR #${pull} inside its bound`,
        );
      if (target.target !== `pull:${pull}`)
        return failed(
          "malformed",
          `the hub answered ${target.target} for PR #${pull}`,
        );
      held.set(pull, target);
    }
  }
  return ok(held);
}

/** The exits whose drive another instance holds: the `refused` class. */
const HELD_ELSEWHERE: ReadonlySet<number> = new Set([
  DRIVE_EXIT.SINGLE_INSTANCE_LOCK,
  DRIVE_EXIT.DRIVE_HELD_BY_OTHER_WORKTREE,
]);

/**
 * Whether a pull request's drive may run or be armed, by its comments as
 * `login` trusts them: every ledger the observe phase could class `driven`,
 * `silent` or `refused` (`sources/ledgers.ts`), and one whose comments the
 * copy does not hold. Wider than those classes, never narrower.
 */
export function mayBeActive(
  listing: readonly unknown[] | null,
  login: string | null,
): boolean {
  if (listing === null) return true;
  const parsed = snapshotFromListing(listing, login).canonical?.parsed;
  if (parsed?.kind !== "ledger") return false;
  const { state, exit } = parsed.ledger.driver;
  return (
    state === "running" || (exit !== undefined && HELD_ELSEWHERE.has(exit))
  );
}

/** The copy of a repository's open pull requests, with the comment listings it holds (null for one whose comments it does not). */
interface HeldPulls {
  pulls: Map<number, HubHeld>;
  listings: Map<number, unknown[] | null>;
}

/**
 * Each of `open` (pull request numbers of `repository`) as the hub holds it
 * within the `background` bound, and again within the `active` bound each
 * one whose drive may run or be armed, as `login` reads its ledger, and
 * whose copy is older.
 */
async function heldPulls(
  hub: Pick<HubTick, "read">,
  repository: string,
  open: readonly number[],
  login: string | null,
  now: number,
): Promise<Held<HeldPulls>> {
  const read = await readPulls(
    hub,
    repository,
    open,
    now - FRESHNESS_BOUND_MS.background,
  );
  if (!read.ok) return read;
  const pulls = read.value;
  const listings = new Map<number, unknown[] | null>();
  for (const [pull, held] of pulls) listings.set(pull, heldComments(held));
  const activeSince = now - FRESHNESS_BOUND_MS.active;
  const stale = open.filter(
    (pull) =>
      (pulls.get(pull)?.confirmedAt ?? 0) < activeSince &&
      mayBeActive(listings.get(pull) ?? null, login),
  );
  if (stale.length === 0) return ok({ pulls, listings });
  const fresh = await readPulls(hub, repository, stale, activeSince);
  if (!fresh.ok) return fresh;
  for (const [pull, held] of fresh.value) {
    pulls.set(pull, held);
    listings.set(pull, heldComments(held));
  }
  return ok({ pulls, listings });
}

/** The open pull requests as the repository's query lists them, the newest first. */
function openNodes(
  copy: HeldPulls,
  open: readonly number[],
  slug: string,
): Held<Record<string, unknown>[]> {
  const nodes: Record<string, unknown>[] = [];
  for (const pull of open) {
    const node = heldOpenPull(copy.pulls.get(pull) as HubHeld, slug);
    if (!node.ok) return node;
    nodes.push(node.value);
  }
  return ok(
    nodes.sort(
      (a, b) =>
        parseMs(b.createdAt as string) - parseMs(a.createdAt as string) ||
        (b.number as number) - (a.number as number),
    ),
  );
}

/** The repository's query as the copy answers it: its open pull requests, and the comments it holds; the rest listed on their own. */
function heldRepositoryRead(
  copy: HeldPulls,
  open: readonly number[],
  nodes: Record<string, unknown>[],
  request: ForgeRequest,
  now: number,
): RepositoryRead {
  const comments = new Map<number, unknown[]>();
  const overflow: number[] = [];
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
    open: nodes,
    comments,
    overflow,
    startedAtMs: Math.min(
      now,
      ...[...copy.pulls.values()].map((held) => held.confirmedAt ?? 0),
    ),
    pages: 0,
    cost: 0,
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
): Held<{ times: Map<number, number>; from: number }> {
  const { recentMerges, mergesSince, recentMergeTimes } = repository.facts;
  const facts = [recentMerges, mergesSince, recentMergeTimes] as const;
  if (facts.includes(undefined) || recentMerges?.value === null)
    return failed("not-held", "the hub holds no merge listing");
  const unreadable = failed(
    "malformed",
    "the hub's merge listing does not read: its list, times and start disagree",
  );
  if (!readTogether(facts)) return unreadable;
  const [listing, covered, at] = facts;
  const pulls = numbers(listing.value);
  const times = pulls === null ? null : mergeTimes(at.value, pulls);
  return times === null || typeof covered.value !== "number"
    ? unreadable
    : ok({ times, from: covered.value });
}

/** Whether every one of `facts` is held, all confirmed by the same read. */
function readTogether<T extends ReadonlyArray<HubHeldFact | undefined>>(
  facts: T,
): facts is T & { readonly [K in keyof T]: HubHeldFact } {
  const [first] = facts;
  return facts.every(
    (one) => one !== undefined && one.confirmedAt === first?.confirmedAt,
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
  const { times, from } = listing.value;
  const startMs = parseMs(start);
  if (!(startMs >= from))
    return failed(
      "not-held",
      `the follow-up window starts at ${start}, before the merges the hub lists (from ${isoFromMs(from)})`,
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
 * The pull requests merged since the start of `window`, as the merged
 * listing gives them, from the copy of `repository` and of each merge it
 * lists, asked of `hub` within the `background` bound.
 */
async function heldMerges(
  hub: Pick<HubTick, "read">,
  repository: HubHeld,
  request: ForgeRequest,
  window: FollowupWindow,
): Promise<Held<HeldMerges>> {
  const listed = listedMerges(repository, window.start);
  if (!listed.ok) return listed;
  const read = await readPulls(
    hub,
    request.repo.slug.toLowerCase(),
    listed.value,
    request.nowMs - FRESHNESS_BOUND_MS.background,
  );
  if (!read.ok) return read;
  const merged: MergedPr[] = [];
  const listings = new Map<number, unknown[] | null>();
  for (const [pull, held] of read.value) {
    const merge = heldMerge(held, request.labels !== null);
    if (!merge.ok) return merge;
    if (!inWindow(window, merge.value)) continue;
    merged.push(merge.value);
    listings.set(pull, heldComments(held));
  }
  merged.sort((a, b) => a.number - b.number);
  return ok({ merged, pulls: read.value, listings });
}

/** Note why the copy did not serve the merges: a copy it may lack or hold out of date quietly, an answer that does not read where the host's operator reads. */
function mergesNotServed(
  repository: string,
  failure: { code: "not-held" | "malformed"; reason: string },
): void {
  const message =
    "the hub's copy did not serve the merges, so they are listed on the forge";
  if (failure.code === "malformed")
    log.warn(message, { repository, reason: failure.reason });
  else log.debug(message, { repository, reason: failure.reason });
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
 * longer holds: listed on the forge in one listing bounded to the days
 * before the window's start, their markers read there.
 */
async function withOwed(
  served: readonly MergedPr[],
  slug: string,
  window: FollowupWindow,
  read: MergedRead,
  reads: TickReads,
): Promise<Outcome<MergedPr[], "unreadable">> {
  if (window.owed.size === 0) return ok([...served]);
  const listed = await reads.pool.run(() =>
    heldRead(reads.bound, "the owed merged pull requests were listed", () =>
      mergedSince(slug, window.listFrom, read, window.start),
    ),
  );
  if (!listed.ok) return listed;
  const owed = listed.value.filter((pr) => window.owed.has(pr.number));
  return ok([...served, ...owed].sort((a, b) => a.number - b.number));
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

/**
 * The reads `readForge` goes through for `request`, its repository's query
 * answered from the hub's copy of the repository (`repository`, its held
 * `repo` target) and of its open pull requests, asked of `hub`; the tick's
 * own `reads` for the login, the pool and the listings the copy does not
 * hold, and for the merges where the copy does not serve them. A failure
 * says why the hub does not serve the forge part: the caller then reads the
 * forge.
 */
export async function hubForgeReads(
  hub: Pick<HubTick, "read">,
  repository: HubHeld,
  request: ForgeRequest,
  reads: TickReads,
  login: string | null,
): Promise<Outcome<ForgeReads, "not-held" | "malformed">> {
  const { slug } = request.repo;
  const open = numbers(repository.facts.openPulls?.value);
  if (open === null)
    return failed("not-held", "the hub holds no open pull request listing");
  const now = currentMs();
  const copy = await heldPulls(hub, slug.toLowerCase(), open, login, now);
  if (!copy.ok) return copy;
  const nodes = openNodes(copy.value, open, slug);
  if (!nodes.ok) return nodes;
  const since = request.report.followupSince;
  const merges =
    request.section.followupCommand === null || since === null
      ? null
      : await heldMerges(
          hub,
          repository,
          request,
          followupWindow(slug, since, request.nowMs),
        );
  if (merges !== null && !merges.ok) mergesNotServed(slug, merges.failure);
  seedListings(reads, slug, copy.value.listings, copy.value.pulls);
  if (merges?.ok === true)
    seedListings(reads, slug, merges.value.listings, merges.value.pulls);
  const read = heldRepositoryRead(copy.value, open, nodes.value, request, now);
  return ok({
    repository: () => Promise.resolve(ok(read)),
    pullRequestComments: reads.pullRequestComments,
    comments: reads.comments,
    login: reads.login,
    pool: reads.pool,
    ...(reads.bound === undefined ? {} : { bound: reads.bound }),
    ...(merges?.ok === true ? mergeReads(merges.value, slug, reads) : {}),
  });
}
