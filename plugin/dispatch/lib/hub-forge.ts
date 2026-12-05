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
 * The merges and their follow-up markers are read on the forge, as without
 * a hub: the hub re-reads a merged pull request only when an event marks it,
 * never on its sweep, so a merge older than the `background` bound would be
 * read through on every tick, many at once in one `read` call that could
 * pass its deadline and stop the hub for the tick.
 *
 * Everything is asked before `readForge` runs, so the hub is never asked in
 * the middle of it. Any open pull request the hub does not answer, or
 * answers without a copy inside its bound, or holds only in part or out of
 * date, sends the whole repository's forge part to the forge: the copy is
 * never mixed into a partial answer, except for copies explicitly marked
 * oversized, which are fetched individually on the forge. The failure is `not-held`
 * for a copy the hub may lack or hold out of date, `malformed` for an
 * answer that does not read or names another target than the one asked. A
 * pull request whose comments the copy does not hold has them listed on the
 * forge, as one with more comments than the repository's query holds.
 *
 * The comments the copy holds become the tick's listings
 * (`TickComments.seed`), as the repository's query's do, so the ledger, the
 * park answers and the claims all read them. They are seeded as begun when
 * the copy was confirmed, so a write this tick made since drops them.
 */
import {
  READ_DEFERRED,
  READ_OVERSIZED,
} from "../../hub/core/host-read-size.ts";
import { log } from "../../shared/log.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { outboundOf } from "../../shared/outbound/failure.ts";
import { parseMs } from "../../shared/time.ts";
import { snapshotFromListing } from "../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { PAGE, readOpenPull, type RepositoryRead } from "./forge-batch.ts";
import { type Held, heldComments, heldOpenPull } from "./hub-forge-facts.ts";
import { HUB_READ_TARGETS, type HubHeld, type HubTick } from "./hub-tick.ts";
import { pool } from "./pool.ts";
import type { ForgeReads } from "./tick-forge.ts";
import type { TickReads } from "./tick-reads.ts";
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

interface PullCopies {
  held: Map<number, HubHeld>;
  oversized: number[];
}

/** One hub request and zero host GraphQL points per page, including continuations. */
export async function readHubPulls(
  hub: Pick<HubTick, "read">,
  repository: string,
  repo: HubHeld,
  now: number,
): Promise<Held<PullCopies>> {
  const pulls = numbers(repo.facts.openPulls?.value);
  if (pulls === null)
    return failed("not-held", "the hub holds no open pull request listing");
  const held = new Map<number, HubHeld>();
  const oversized: number[] = [];
  // One wave: a page's deferred continuations all run together, at most one
  // page's worth in flight, so the continuation window serves them in the
  // waves its per-call deadline covers. A narrower pool queues a page of
  // single-copy continuations into many waves — 49 of them take nine waves
  // at six wide — and a healthy hub answering each wave in half a second
  // still runs past the window, sending the repository to the forge read.
  const continuations = pool(HUB_READ_TARGETS);
  async function page(
    batch: number[],
    continuing = false,
  ): Promise<Held<void>> {
    const ask = () =>
      hub.read(
        batch.map((pull) => ({ kind: "pull", repository, pull })),
        now - FRESHNESS_BOUND_MS.background,
        now - FRESHNESS_BOUND_MS.active,
        continuing,
      );
    const answer = await (continuing ? continuations.run(ask) : ask());
    if (answer === null || answer.length !== batch.length)
      return failed(
        "not-held",
        "the hub answered no read of the pull requests",
      );
    const deferred: number[] = [];
    for (const [index, pull] of batch.entries()) {
      const target = answer[index] ?? null;
      if (target === READ_OVERSIZED) oversized.push(pull);
      else if (target === READ_DEFERRED) deferred.push(pull);
      else if (target === null)
        return failed(
          "not-held",
          `the hub holds no copy of PR #${pull} inside its bound`,
        );
      else if (target.target !== `pull:${pull}`)
        return failed(
          "malformed",
          `the hub answered ${target.target} for PR #${pull}`,
        );
      else held.set(pull, target);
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
  for (let at = 0; at < pulls.length; at += HUB_READ_TARGETS)
    batches.push(page(pulls.slice(at, at + HUB_READ_TARGETS)));
  for (const result of await Promise.all(batches))
    if (!result.ok) return result;
  return ok({ held, oversized });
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

/** Check the copies' age at the point of use, using the host's reading of the drive ledgers. */
function heldPulls(
  pulls: Map<number, HubHeld>,
  login: string | null,
  now: number,
): Held<HeldPulls> {
  const listings = new Map<number, unknown[] | null>();
  const activeSince = now - FRESHNESS_BOUND_MS.active;
  for (const [pull, held] of pulls) {
    const confirmedAt = held.confirmedAt ?? 0;
    if (confirmedAt < now - FRESHNESS_BOUND_MS.background)
      return failed(
        "not-held",
        `the hub holds no copy of PR #${pull} inside its bound`,
      );
    const listing = heldComments(held);
    if (confirmedAt < activeSince && mayBeActive(listing, login))
      return failed(
        "not-held",
        `the hub holds no copy of active PR #${pull} inside its bound`,
      );
    listings.set(pull, listing);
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
  return ok(nodes);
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

/**
 * The reads `readForge` goes through for `request`, its repository's query
 * answered from the previously requested copies of its open pull requests.
 * The tick's own `reads` supply the login, the pool, the merges and the
 * listings the copy does not hold. A failure says why the hub does not serve
 * the forge part, so the caller can read the forge.
 */
export async function hubForgeReads(
  pulls: Held<PullCopies>,
  request: ForgeRequest,
  reads: TickReads,
  login: string | null,
  now: number,
): Promise<Outcome<ForgeReads, "not-held" | "malformed">> {
  if (!pulls.ok) return pulls;
  const { slug } = request.repo;
  const open = [...pulls.value.held.keys()];
  const copy = heldPulls(pulls.value.held, login, now);
  if (!copy.ok) return copy;
  const nodes = openNodes(copy.value, open, slug);
  if (!nodes.ok) return nodes;
  const oversized = await Promise.all(
    pulls.value.oversized.map(async (pull) => ({
      pull,
      answer: await reads.pool.run(() => readOpenPull(slug, pull, reads.bound)),
    })),
  );
  let cost = 0;
  const overflow: number[] = [];
  for (const { pull, answer } of oversized) {
    if (!answer.ok) {
      log.warn("the oversized pull request did not read on the forge", {
        repository: slug,
        pull,
        failure: outboundOf(answer.failure)?.code ?? answer.failure.code,
        reason: answer.failure.reason,
      });
      return failed("not-held", answer.failure.reason, answer.failure);
    }
    cost += answer.value.cost;
    if (answer.value.node !== null) {
      nodes.value.push(answer.value.node);
      overflow.push(pull);
    }
  }
  for (const [pull, listing] of copy.value.listings)
    if (listing !== null)
      reads.comments.seed(
        slug,
        pull,
        listing,
        copy.value.pulls.get(pull)?.confirmedAt ?? 0,
      );
  const read = heldRepositoryRead(copy.value, open, nodes.value, request, now, {
    overflow,
    requests: oversized.length,
    cost,
  });
  return ok({
    repository: () => Promise.resolve(ok(read)),
    pullRequestComments: reads.pullRequestComments,
    comments: reads.comments,
    login: reads.login,
    pool: reads.pool,
    ...(reads.bound === undefined ? {} : { bound: reads.bound }),
  });
}
