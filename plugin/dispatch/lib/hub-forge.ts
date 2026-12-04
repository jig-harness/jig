/**
 * The forge's part of an enrolled host's tick, from the hub's copy: the
 * reads `readForge` (`tick-forge.ts`) goes through, answered by the hub
 * instead of the forge, so the tick takes the hub's facts apart with the
 * same readers, in the same order, as the forge's (`hub-forge-facts.ts`
 * rebuilds their shapes).
 *
 * The repository's held copy (asked when the tick opened it, `hub-world.ts`)
 * names its open pull requests and its recent merges. Every pull request
 * among them is asked in `read` calls of at most `HUB_READ_TARGETS`,
 * confirmed within the `background` bound. One whose drive may run or be
 * armed (its ledger says its driver runs, or another instance holds it, or
 * the copy holds none of its comments to tell) is `active`: it is asked
 * again within the 10-minute bound unless its copy already is. The merges
 * are served only where the follow-up window starts inside what the copy's
 * merge listing covers (the closed-work retention before its
 * confirmation); otherwise they are listed on the forge, as without a hub.
 *
 * Everything is asked before `readForge` runs, so the hub is never asked in
 * the middle of it. Any target the hub does not answer, or answers without a
 * copy inside its bound, or holds in part (`hub-forge-facts.ts`), sends the
 * whole repository's forge part to the forge: the copy is never mixed into
 * a partial answer. A pull request whose comments the copy does not hold has
 * them listed on the forge, as one with more comments than the repository's
 * query holds.
 *
 * The comments the copy holds become the tick's listings
 * (`TickComments.seed`), as the repository's query's do, so the ledger, the
 * park answers, the claims and the follow-up markers all read them. They are
 * seeded as begun when the copy was confirmed, so a write this tick made
 * since drops them, and a merge's markers read from them are never kept for
 * a later tick (`merge-reads.ts`).
 */
import { RETENTION } from "../../hub/core/trimming.ts";
import { swallow } from "../../shared/errors.ts";
import { ok } from "../../shared/outcome.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import { snapshotFromListing } from "../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { type CommentsRead, PAGE, type RepositoryRead } from "./forge-batch.ts";
import { HUB_READ_TARGETS, type HubHeld, type HubTick } from "./hub-tick.ts";
import { heldComments, heldMerge, heldOpenPull } from "./hub-forge-facts.ts";
import type { ForgeReads } from "./tick-forge.ts";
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
 * `notOlderThan`, asked of `hub` one `read` at a time; null when any is not.
 */
async function readPulls(
  hub: Pick<HubTick, "read">,
  repository: string,
  pulls: readonly number[],
  notOlderThan: number,
): Promise<Map<number, HubHeld> | null> {
  const held = new Map<number, HubHeld>();
  for (let at = 0; at < pulls.length; at += HUB_READ_TARGETS) {
    const batch = pulls.slice(at, at + HUB_READ_TARGETS);
    const answer = await hub.read(
      batch.map((pull) => ({ kind: "pull" as const, repository, pull })),
      notOlderThan,
    );
    if (answer === null) return null;
    for (const [index, pull] of batch.entries()) {
      const target = answer[index] ?? null;
      if (target === null || target.target !== `pull:${pull}`) return null;
      held.set(pull, target);
    }
  }
  return held;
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

/**
 * The merges the copy serves for `request`: its merge listing, when the
 * follow-up stage reads merges and its window starts inside what the
 * listing covers; null when the forge lists them.
 */
function servedMerges(
  repository: HubHeld,
  request: ForgeRequest,
): number[] | null {
  if (request.section.followupCommand === null) return [];
  const listed = numbers(repository.facts.recentMerges?.value);
  const since = parseMs(request.report.followupSince ?? "");
  const covered = (repository.confirmedAt ?? 0) - RETENTION.closedWorkFacts;
  return listed !== null && Number.isFinite(since) && since >= covered
    ? listed
    : null;
}

/** The comments the copy holds of `pulls`, as the comments query gives them; the rest listed on their own. */
function heldCommentsRead(
  pulls: readonly number[],
  listings: ReadonlyMap<number, unknown[] | null>,
  startedAtMs: number,
): CommentsRead {
  const comments = new Map<number, unknown[]>();
  const overflow: number[] = [];
  for (const pull of pulls) {
    const listing = listings.get(pull) ?? null;
    if (listing === null) overflow.push(pull);
    else comments.set(pull, listing);
  }
  return { comments, overflow, startedAtMs, pages: 0, cost: 0, source: "hub" };
}

/**
 * The merges of `pulls` merged at or after `since`, as `mergedSince` lists
 * them, with their labels and descriptions where `withLabels` (the
 * repository turns dispatch labels on, so the listing reads them); null when
 * one does not read.
 */
function mergesSince(
  pulls: ReadonlyMap<number, HubHeld>,
  merges: readonly number[],
  since: string,
  withLabels: boolean,
): MergedPr[] | null {
  const out: MergedPr[] = [];
  for (const number of merges) {
    const held = pulls.get(number);
    const merge = held === undefined ? null : heldMerge(held, withLabels);
    if (merge === null) return null;
    if (parseMs(merge.mergedAt) >= parseMs(since)) out.push(merge);
  }
  return out.sort((a, b) => a.number - b.number);
}

/** The copy of a repository's pull requests a forge part reads, with the comment listings it holds (null for one whose comments it does not). */
interface HeldPulls {
  pulls: Map<number, HubHeld>;
  listings: Map<number, unknown[] | null>;
}

/** The forge's login, or undefined when it does not read: the direct read then reads it again and reports its failure. */
async function loginOf(reads: TickReads): Promise<string | null | undefined> {
  try {
    return await reads.login();
  } catch (error) {
    swallow(
      error,
      "the forge's login did not read, so the forge part is read directly",
    );
    return undefined;
  }
}

/**
 * Each of `open` and `merges` (pull request numbers of `repository`) as the
 * hub holds it within the `background` bound, and again within the
 * `active` bound each open one whose drive may run or be armed and whose
 * copy is older; null when any is not held so.
 */
async function heldPulls(
  hub: Pick<HubTick, "read">,
  repository: string,
  wanted: { open: readonly number[]; merges: readonly number[] },
  reads: TickReads,
  now: number,
): Promise<HeldPulls | null> {
  const pulls = await readPulls(
    hub,
    repository,
    [...wanted.open, ...wanted.merges],
    now - FRESHNESS_BOUND_MS.background,
  );
  if (pulls === null) return null;
  const login = await loginOf(reads);
  if (login === undefined) return null;
  const listings = new Map<number, unknown[] | null>();
  for (const [pull, held] of pulls) listings.set(pull, heldComments(held));
  const activeSince = now - FRESHNESS_BOUND_MS.active;
  const stale = wanted.open.filter(
    (pull) =>
      (pulls.get(pull)?.confirmedAt ?? 0) < activeSince &&
      mayBeActive(listings.get(pull) ?? null, login),
  );
  if (stale.length === 0) return { pulls, listings };
  const fresh = await readPulls(hub, repository, stale, activeSince);
  if (fresh === null) return null;
  for (const [pull, held] of fresh) {
    pulls.set(pull, held);
    listings.set(pull, heldComments(held));
  }
  return { pulls, listings };
}

/** The open pull requests as the repository's query lists them, the newest first; null when one is held only in part. */
function openNodes(
  copy: HeldPulls,
  open: readonly number[],
  slug: string,
): Record<string, unknown>[] | null {
  const nodes: Record<string, unknown>[] = [];
  for (const pull of open) {
    const held = copy.pulls.get(pull);
    const node = held === undefined ? null : heldOpenPull(held, slug);
    if (node === null) return null;
    nodes.push(node);
  }
  return nodes.sort(
    (a, b) =>
      parseMs(b.createdAt as string) - parseMs(a.createdAt as string) ||
      (b.number as number) - (a.number as number),
  );
}

/** Hold each comment listing the copy holds as the tick's listing, begun when its copy was confirmed. */
function seedListings(copy: HeldPulls, slug: string, reads: TickReads): void {
  for (const [pull, listing] of copy.listings)
    if (listing !== null)
      reads.comments.seed(
        slug,
        pull,
        listing,
        copy.pulls.get(pull)?.confirmedAt ?? 0,
      );
}

/**
 * The reads `readForge` goes through for `request`, answered from the hub's
 * copy of the repository (`repository`, its held `repo` target) and of its
 * pull requests, asked of `hub`; the tick's own `reads` for the login, the
 * pool and the listings the copy does not hold. Null when the hub does not
 * serve the whole forge part: the caller then reads the forge.
 */
export async function hubForgeReads(
  hub: Pick<HubTick, "read">,
  repository: HubHeld,
  request: ForgeRequest,
  reads: TickReads,
): Promise<ForgeReads | null> {
  const { slug } = request.repo;
  const open = numbers(repository.facts.openPulls?.value);
  if (open === null) return null;
  const merges = servedMerges(repository, request);
  const now = currentMs();
  const copy = await heldPulls(
    hub,
    slug.toLowerCase(),
    { open, merges: merges ?? [] },
    reads,
    now,
  );
  if (copy === null) return null;
  const merged =
    merges === null
      ? null
      : mergesSince(
          copy.pulls,
          merges,
          request.report.followupSince ?? "",
          request.labels !== null,
        );
  const nodes = openNodes(copy, open, slug);
  if (nodes === null || (merges !== null && merged === null)) return null;
  const startedAtMs = Math.min(
    now,
    ...[...copy.pulls.values()].map((held) => held.confirmedAt ?? 0),
  );
  seedListings(copy, slug, reads);
  const read: RepositoryRead = {
    ...heldCommentsRead(open, copy.listings, startedAtMs),
    target: request.repo,
    mode: "full",
    pageSize: PAGE,
    // The configuration is the world view's own read; the forge part reads none.
    config: null,
    open: nodes,
  };
  return {
    repository: () => Promise.resolve(ok(read)),
    comments: reads.comments,
    login: reads.login,
    pool: reads.pool,
    ...(reads.bound === undefined ? {} : { bound: reads.bound }),
    ...(merged === null
      ? { pullRequestComments: reads.pullRequestComments }
      : {
          pullRequestComments: (_slug, prs) =>
            Promise.resolve(
              ok(heldCommentsRead(prs, copy.listings, startedAtMs)),
            ),
          merged: () => Promise.resolve(ok(merged)),
        }),
  };
}
