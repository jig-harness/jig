/**
 * The forge's part of an enrolled host's tick, from the hub's copy: the
 * reads `readForge` (`tick-forge.ts`) goes through, answered by the hub
 * instead of the forge where it holds them, so the tick takes the hub's
 * facts apart with the same readers, in the same order, as the forge's
 * (`hub-forge-facts.ts` rebuilds their shapes).
 *
 * The repository's held copy (asked when the tick opened it, `hub-world.ts`)
 * names its open pull requests. Each is asked once in `read` calls of at most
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
 * never mixed into a partial answer. Why is the answer's failure: `not-held`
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
import { parseLedger } from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { parseMs } from "../../shared/time.ts";
import { snapshotFromListing } from "../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { PAGE, type RepositoryRead } from "./forge-batch.ts";
import { type Held, heldComments, heldOpenPull } from "./hub-forge-facts.ts";
import { HUB_READ_TARGETS, type HubHeld, type HubTick } from "./hub-tick.ts";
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

/**
 * A repository's open pulls, requested in parallel pages within the tick's
 * shared read deadline. A page costs one hub request and zero GraphQL points
 * on the host. A missing copy or an answer that names another target fails
 * this repository's forge part.
 */
export async function readHubPulls(
  hub: Pick<HubTick, "read">,
  repository: string,
  repo: HubHeld,
  now: number,
): Promise<Held<Map<number, HubHeld>>> {
  const pulls = numbers(repo.facts.openPulls?.value);
  if (pulls === null)
    return failed("not-held", "the hub holds no open pull request listing");
  const batches: number[][] = [];
  for (let at = 0; at < pulls.length; at += HUB_READ_TARGETS)
    batches.push(pulls.slice(at, at + HUB_READ_TARGETS));
  const pages = await Promise.all(
    batches.map((batch) =>
      hub.read(
        batch.map((pull) => ({ kind: "pull", repository, pull })),
        now - FRESHNESS_BOUND_MS.background,
        now - FRESHNESS_BOUND_MS.active,
      ),
    ),
  );
  const held = new Map<number, HubHeld>();
  for (const [at, batch] of batches.entries()) {
    const answer = pages[at];
    if (answer == null)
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
  const snapshot = snapshotFromListing(listing, login);
  const parsed = snapshot.canonical?.parsed;
  const runs = (
    ledger: ReturnType<typeof parseLedger> | undefined,
  ): boolean => {
    if (ledger?.kind !== "ledger") return false;
    const { state, exit } = ledger.ledger.driver;
    return (
      state === "running" || (exit !== undefined && HELD_ELSEWHERE.has(exit))
    );
  };
  // Hub comments lack live permission evidence. A valid active ledger
  // whose author has yet to be verified still needs the active freshness bound.
  return (
    runs(parsed) ||
    snapshot.untrusted.some((comment) => runs(parseLedger(comment.body)))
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

/**
 * The reads `readForge` goes through for `request`, its repository's query
 * answered from the previously requested copies of its open pull requests.
 * The tick's own `reads` supply the login, the pool, the merges and the
 * listings the copy does not hold. A failure says why the hub does not serve
 * the forge part, so the caller can read the forge.
 */
export function hubForgeReads(
  pulls: Held<Map<number, HubHeld>>,
  request: ForgeRequest,
  reads: TickReads,
  login: string | null,
  now: number,
): Outcome<ForgeReads, "not-held" | "malformed"> {
  if (!pulls.ok) return pulls;
  const { slug } = request.repo;
  const open = [...pulls.value.keys()];
  const copy = heldPulls(pulls.value, login, now);
  if (!copy.ok) return copy;
  const nodes = openNodes(copy.value, open, slug);
  if (!nodes.ok) return nodes;
  for (const [pull, listing] of copy.value.listings)
    if (listing !== null)
      reads.comments.seed(
        slug,
        pull,
        listing,
        copy.value.pulls.get(pull)?.confirmedAt ?? 0,
      );
  const read = heldRepositoryRead(copy.value, open, nodes.value, request, now);
  return ok({
    repository: () => Promise.resolve(ok(read)),
    pullRequestComments: reads.pullRequestComments,
    comments: reads.comments,
    login: reads.login,
    pool: reads.pool,
    ...(reads.bound === undefined ? {} : { bound: reads.bound }),
  });
}
