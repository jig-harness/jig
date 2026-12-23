/**
 * The merged pull requests a window's conflict rates count, read from the
 * forge through its governed transport (`ghCall`: the shared budget, the
 * call's deadline, the cost ledger, the closed failure classes).
 *
 * One listing of the repository's merged pull requests, the most recently
 * updated first, each with its merge commit, its head, the files it changed,
 * its commit messages and author dates (which tell the first-parent
 * commits of a rebase merge apart) and whether its branch was force-pushed.
 * A merged pull request is updated no earlier than it merged, so the listing
 * stops at the first one updated before the window: every one after it
 * merged before the window too.
 *
 * A cache (`CohortCache`) keeps the pull requests a listing read. The next
 * listing over a window it covers stops at the first pull request updated before
 * the kept listing began, less `RELIST_MARGIN_MS`, and takes the rest from
 * what was kept. A listing that reaches `COHORT_LIMIT` pull requests before
 * it stops is cut, and does not read: a cohort read in part would count too
 * few pull requests for the paths it missed. A cut listing keeps what it read
 * and where it stopped in its cache. A resumed scan reads updates from the
 * head before the cohort is complete. Both scans share one run's budget.
 * A listing read exactly to the bound reads one more pull request to tell
 * whether it ends there.
 */
import {
  isRecord,
  isString,
  valueAt,
} from "../../../../../../plugin/shared/guards.ts";
import {
  failed,
  type Failure,
  ok,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import { graphqlAnswer } from "../../../../../../plugin/shared/outbound/github.ts";
import { readShrinking } from "../../../../../../plugin/shared/outbound/paging.ts";
import { isoFromMs, parseMs } from "../../../../../../plugin/shared/time.ts";
import {
  ghCall,
  ghRepoEnv,
} from "../../../../../../plugin/shared/drive/proc.ts";

const COHORT_SCHEMA = "merged-pr-cohort/v1";

/** The query's name, which the cost ledger records the listing under. */
const COHORT_QUERY_NAME = "ConflictRatesCohort";

/** The pull requests a page asks for: the forge charges about two points for a page this size. */
const COHORT_PAGE = 50;

/**
 * The most pull requests one listing reads, about 40 points of the forge's
 * hourly budget at the page size above; a listing that reaches it is cut
 * and keeps the previous rates.
 */
export const COHORT_LIMIT = 1000;

/** How far before the kept listing began the next one reaches again, for a pull request the forge recorded late. */
export const RELIST_MARGIN_MS = 3_600_000;

/** Files and commits read with each pull request; a pull request with more files is marked cut. */
const ITEMS = 100;

const QUERY = `query ${COHORT_QUERY_NAME}($owner: String!, $name: String!, $first: Int!, $after: String) {
  rateLimit { cost remaining resetAt limit }
  repository(owner: $owner, name: $name) {
    nameWithOwner
    defaultBranchRef { name }
    pullRequests(states: MERGED, first: $first, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number createdAt updatedAt mergedAt headRefOid baseRefName
        mergeCommit { oid }
        files(first: ${ITEMS}) { pageInfo { hasNextPage } nodes { path } }
        commits(first: ${ITEMS}) { totalCount nodes { commit { message authoredDate committedDate } } }
        timelineItems(first: 1, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) { nodes { __typename } }
      }
    }
  }
}`;

/** One commit of a pull request's branch, as the forge lists it. */
export interface CohortCommit {
  message: string;
  authoredAt: string;
  committedAt: string;
}

/** One merged pull request of the cohort. */
export interface CohortPr {
  number: number;
  createdAt: string;
  mergedAt: string;
  /** The commit it landed as on its base branch: the merge commit, the squashed commit, or a rebase merge's last commit. */
  mergeCommit: string | null;
  headRefOid: string | null;
  baseRefName: string;
  /** The files the forge lists for it, at most one page. */
  files: string[];
  /** Whether it changed more files than one page lists. */
  filesCut: boolean;
  commitCount: number;
  /** Its branch's commits, at most one page. */
  commits: CohortCommit[];
  /** Whether the forge records a force-push of its branch, which can hide a rebase's conflicts. */
  forcePushed: boolean;
}

/** Where a listing cut at its bound stopped: the cursor of the next page, and what it read so far. */
export interface CohortCursor {
  /** Null when the refresh has yet to start. */
  after: string | null;
  /** The update time to reach when resuming an incremental read. */
  refreshFrom?: string | undefined;
  /** Pull requests the cut listing returned, those merged before the window included. */
  listed?: number;
  pages?: number;
  /** The forge's points its pages cost so far; null when it reported none. */
  cost?: number | null;
}

/** What a listing read, kept for the next one. */
export interface CohortCache {
  schema: typeof COHORT_SCHEMA;
  repository: string;
  /** The window's start the listing reached back to; null for the whole history. */
  since: string | null;
  /** When the listing began. */
  listedAt: string;
  prs: CohortPr[];
  /** Where a listing cut at its bound stopped, to continue next run; null or absent when it reached the end. */
  cursor?: CohortCursor | null;
}

export interface CohortListing {
  pages: number;
  /** Pull requests the listing returned, those merged before the window included. */
  listed: number;
  /** Pull requests taken from the kept listing rather than listed again. */
  reused: number;
  /** The forge's points the pages cost, as it reported them; null when it reported none. */
  cost: number | null;
  /** How far back the listing reached: the window's start, or the kept listing's. */
  from: "window" | "previous listing";
}

export interface Cohort {
  repository: string;
  defaultBranch: string | null;
  /** The pull requests merged inside the window, by number. */
  prs: CohortPr[];
  listing: CohortListing;
  /** What to keep for the next listing. */
  cache: CohortCache;
}

export type CohortCode = "unreadable" | "cut";

export type CohortFailure = Failure<CohortCode> & { cache?: CohortCache };

export type CohortRead =
  | { ok: true; value: Cohort }
  | { ok: false; failure: CohortFailure };

/** One page of the listing, `size` pull requests after the cursor `after`. */
export type AskCohortPage = (
  after: string | null,
  size: number,
) => Promise<Outcome<unknown, "unreadable" | "too-costly">>;

const field = valueAt;
const text = isString;
const instant = (v: unknown): v is string =>
  text(v) && Number.isFinite(parseMs(v));

function commitDetails(
  message: unknown,
  authoredAt: unknown,
  committedAt: unknown,
): CohortCommit | null {
  return text(message) && instant(authoredAt) && instant(committedAt)
    ? { message, authoredAt, committedAt }
    : null;
}

function commitOf(node: unknown): CohortCommit | null {
  const commit = field(node, "commit");
  return commitDetails(
    field(commit, "message"),
    field(commit, "authoredDate"),
    field(commit, "committedDate"),
  );
}

/** The files a pull request lists and whether it lists them all; null when either does not read, the forge's own answer on more pages included. */
function filesOf(
  node: Record<string, unknown>,
): { paths: string[]; cut: boolean } | null {
  const nodes = field(node, "files", "nodes");
  const more = field(node, "files", "pageInfo", "hasNextPage");
  if (!Array.isArray(nodes) || typeof more !== "boolean") return null;
  const paths = nodes.map((f) => field(f, "path"));
  return paths.every((p): p is string => text(p) && p !== "")
    ? { paths, cut: more }
    : null;
}

function commitsOf(node: Record<string, unknown>): CohortCommit[] | null {
  const nodes = field(node, "commits", "nodes");
  if (!Array.isArray(nodes)) return null;
  const commits = nodes.map(commitOf);
  return commits.every((c): c is CohortCommit => c !== null) ? commits : null;
}

/** One pull request of a page, or null when it does not read. */
function cohortPrOf(node: unknown): CohortPr | null {
  if (!isRecord(node) || typeof node.number !== "number") return null;
  const { createdAt, mergedAt, headRefOid, baseRefName } = node;
  if (!instant(createdAt) || !instant(mergedAt) || !text(baseRefName))
    return null;
  const files = filesOf(node);
  const commits = commitsOf(node);
  const count = field(node, "commits", "totalCount");
  const pushes = field(node, "timelineItems", "nodes");
  const oid = field(node, "mergeCommit", "oid");
  if (
    files === null ||
    commits === null ||
    typeof count !== "number" ||
    !Array.isArray(pushes)
  )
    return null;
  return {
    number: node.number,
    createdAt,
    mergedAt,
    mergeCommit: text(oid) && oid !== "" ? oid : null,
    headRefOid: text(headRefOid) && headRefOid !== "" ? headRefOid : null,
    baseRefName,
    files: files.paths,
    filesCut: files.cut,
    commitCount: count,
    commits,
    forcePushed: pushes.length > 0,
  };
}

function cachedPr(value: unknown): CohortPr | null {
  if (!isRecord(value)) return null;
  const v = value;
  const strings = (list: unknown) =>
    Array.isArray(list) && list.every((s) => text(s));
  // Refresh caches that only hold headlines, which lack the message we compare.
  const commits = Array.isArray(v.commits)
    ? v.commits.map((c) =>
        commitDetails(
          field(c, "message"),
          field(c, "authoredAt"),
          field(c, "committedAt"),
        ),
      )
    : null;
  if (
    typeof v.number !== "number" ||
    !instant(v.createdAt) ||
    !instant(v.mergedAt) ||
    !(v.mergeCommit === null || text(v.mergeCommit)) ||
    !(v.headRefOid === null || text(v.headRefOid)) ||
    !text(v.baseRefName) ||
    !strings(v.files) ||
    typeof v.filesCut !== "boolean" ||
    typeof v.commitCount !== "number" ||
    commits === null ||
    commits.some((c) => c === null) ||
    typeof v.forcePushed !== "boolean"
  )
    return null;
  return {
    number: v.number,
    createdAt: v.createdAt,
    mergedAt: v.mergedAt,
    mergeCommit: v.mergeCommit,
    headRefOid: v.headRefOid,
    baseRefName: v.baseRefName,
    files: v.files as string[],
    filesCut: v.filesCut,
    commitCount: v.commitCount,
    commits: commits as CohortCommit[],
    forcePushed: v.forcePushed,
  };
}

const nonNegative = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** A kept cursor as it reads, `null` when absent, or undefined when it does not read. */
function cursorOf(value: unknown): CohortCursor | null | undefined {
  if (value === undefined || value === null) return null;
  if (text(value)) return value === "" ? undefined : { after: value };
  if (!isRecord(value)) return undefined;
  const { after, refreshFrom } = value;
  if (after !== null && (!text(after) || after === "")) return undefined;
  if (refreshFrom !== undefined && !instant(refreshFrom)) return undefined;
  if (after === null && refreshFrom === undefined) return undefined;
  const counts = cursorCounts(value);
  return counts === null ? undefined : { after, refreshFrom, ...counts };
}

function cursorCounts(value: Record<string, unknown>) {
  const listed = value.listed ?? 0;
  const pages = value.pages ?? 0;
  const cost = value.cost ?? null;
  if (!nonNegative(listed) || !nonNegative(pages)) return null;
  if (
    cost !== null &&
    (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)
  )
    return null;
  return { listed, pages, cost };
}

/** A kept listing, or null when it does not read: a listing that is not reused. */
export function parseCohortCache(value: unknown): CohortCache | null {
  if (
    !isRecord(value) ||
    value.schema !== COHORT_SCHEMA ||
    !text(value.repository) ||
    !(value.since === null || instant(value.since)) ||
    !instant(value.listedAt) ||
    !Array.isArray(value.prs)
  )
    return null;
  const prs = value.prs.map(cachedPr);
  if (prs.some((p) => p === null)) return null;
  const rawCursor =
    value.cursor !== undefined
      ? value.cursor
      : value.next !== undefined
        ? value.next
        : value.after;
  const cursor = cursorOf(rawCursor);
  if (cursor === undefined) return null;
  return {
    schema: COHORT_SCHEMA,
    repository: value.repository,
    since: value.since,
    listedAt: value.listedAt,
    prs: prs as CohortPr[],
    cursor,
  };
}

/** Whether a kept listing reached back at least as far as the window's start. */
function reachesWindow(
  keptSince: string | null,
  since: number | null,
): boolean {
  if (keptSince === null) return true;
  return since !== null && parseMs(keptSince) <= since;
}

/** Whether a complete kept listing covers the window: the same repository, reaching back at least as far. */
function covers(
  kept: CohortCache | null,
  repository: string,
  since: number | null,
): kept is CohortCache {
  if (kept === null || kept.repository !== repository) return false;
  if (kept.cursor != null) return false;
  return reachesWindow(kept.since, since);
}

interface Page {
  /** The page size that read: the next page starts from it. */
  size: number;
  repository: string;
  defaultBranch: string | null;
  nodes: unknown[];
  next: string | null;
  cost: number | null;
}

/** The cursor to the listing's next page, null at its last; the forge must say which. */
function nextCursor(listing: unknown): Outcome<string | null, "unreadable"> {
  const more = field(listing, "pageInfo", "hasNextPage");
  const cursor = field(listing, "pageInfo", "endCursor");
  if (typeof more !== "boolean")
    return failed(
      "unreadable",
      "the listing does not say whether it has another page",
    );
  if (!more) return ok(null);
  return text(cursor) && cursor !== ""
    ? ok(cursor)
    : failed("unreadable", "the listing has another page and no cursor to it");
}

/** The forge's own error text from a GraphQL answer's `errors`. */
function graphqlErrors(errors: unknown): string {
  const list = Array.isArray(errors) ? errors : [errors];
  return list
    .flatMap((item) =>
      text(item)
        ? [item]
        : isRecord(item) && text(item.message) && item.message !== ""
          ? [item.message]
          : [],
    )
    .join("; ");
}

function pageOf(answer: unknown, size: number): Outcome<Page, "unreadable"> {
  if (isRecord(answer) && answer.errors !== undefined) {
    const said = graphqlErrors(answer.errors);
    return failed(
      "unreadable",
      `the forge answered the listing with errors${said === "" ? "" : `: ${said}`}`,
    );
  }
  const repository = field(answer, "data", "repository");
  const name = field(repository, "nameWithOwner");
  const listing = field(repository, "pullRequests");
  const nodes = field(listing, "nodes");
  if (!text(name) || !Array.isArray(nodes))
    return failed(
      "unreadable",
      "the merged pull request listing does not read",
    );
  const next = nextCursor(listing);
  if (!next.ok) return next;
  const branch = field(repository, "defaultBranchRef", "name");
  const cost = field(answer, "data", "rateLimit", "cost");
  return ok({
    size,
    repository: name,
    defaultBranch: text(branch) && branch !== "" ? branch : null,
    nodes,
    next: next.value,
    cost: typeof cost === "number" ? cost : null,
  });
}

export interface CohortInput {
  /** The window, milliseconds since the epoch; null is open. */
  since: number | null;
  until: number | null;
  now: number;
  /** The kept listing as it was read from its file; anything that does not read is not reused. */
  cache: unknown;
  ask: AskCohortPage;
  pageSize?: number;
  limit?: number;
}

interface Walk {
  repository: string | null;
  defaultBranch: string | null;
  /** Pull requests this run listed. */
  listed: Map<number, CohortPr>;
  /** Pull requests taken from the kept listing rather than listed again. */
  carried: CohortPr[];
  /** Pull requests this run listed. */
  count: number;
  /** Pull requests the whole listing listed, the kept ones before this run included. */
  totalListed: number;
  pages: number;
  cost: number | null;
  stopAt: number;
  reusing: boolean;
  /** The start of this scan's update range, when narrower than the window. */
  refreshFrom: number | null;
  /** When the current scan began. */
  listedAt: number;
}

function refreshFloor(walk: Walk, since: number | null): number {
  return Math.max(
    since ?? Number.NEGATIVE_INFINITY,
    walk.refreshFrom ?? Number.NEGATIVE_INFINITY,
  );
}

function readPage(
  walk: Walk,
  page: Page,
  kept: CohortCache | null,
  since: number | null,
): Outcome<boolean, "unreadable" | "foreign-cache"> {
  if (walk.repository !== null && page.repository !== walk.repository) {
    return failed(
      walk.count === 0 && kept?.cursor != null ? "foreign-cache" : "unreadable",
      "the merged pull request listing changed repository",
    );
  }
  if (walk.repository === null && covers(kept, page.repository, since)) {
    walk.reusing = true;
    walk.carried = kept.prs;
    walk.refreshFrom = parseMs(kept.listedAt) - RELIST_MARGIN_MS;
  }
  walk.repository = page.repository;
  walk.defaultBranch = page.defaultBranch;
  walk.stopAt = refreshFloor(walk, since);
  walk.pages += 1;
  if (page.cost !== null) walk.cost = (walk.cost ?? 0) + page.cost;
  return takePage(walk, page);
}

/** Read one page into `walk`; whether the listing is done. */
function takePage(walk: Walk, page: Page): Outcome<boolean, "unreadable"> {
  for (const node of page.nodes) {
    const updated = field(node, "updatedAt");
    if (!instant(updated))
      return failed("unreadable", "a merged pull request has no update time");
    if (parseMs(updated) < walk.stopAt) return ok(true);
    const pr = cohortPrOf(node);
    if (pr === null)
      return failed(
        "unreadable",
        `merged pull request ${String(field(node, "number"))} of the listing does not read`,
      );
    walk.count += 1;
    walk.totalListed += 1;
    walk.listed.set(pr.number, pr);
  }
  return ok(page.next === null);
}

/** Ask one page, at half the size each time the forge runs out of time on it. */
async function askPage(
  ask: AskCohortPage,
  after: string | null,
  size: number,
): Promise<Outcome<Page, "unreadable">> {
  const read = await readShrinking(
    size,
    (n) => ask(after, n),
    (failure) => failure.code === "too-costly",
  );
  if (!read.outcome.ok) {
    const { failure } = read.outcome;
    return failure.code === "too-costly"
      ? failed(
          "unreadable",
          `${failure.reason}: the forge ran out of time on one merged pull request`,
          failure,
        )
      : (read.outcome as Outcome<never, "unreadable">);
  }
  return pageOf(read.outcome.value, read.size);
}

const inWindow = (pr: CohortPr, since: number | null, until: number | null) => {
  const at = parseMs(pr.mergedAt);
  return (since === null || at >= since) && (until === null || at < until);
};

/** A fresh walk of the listing. */
function startWalk(now: number): Walk {
  return {
    repository: null,
    defaultBranch: null,
    listed: new Map(),
    carried: [],
    count: 0,
    totalListed: 0,
    pages: 0,
    cost: null,
    stopAt: Number.NEGATIVE_INFINITY,
    reusing: false,
    refreshFrom: null,
    listedAt: now,
  };
}

/** Whether the listing ends at the bound: reads one more pull request after a full walk. */
async function pastBound(
  walk: Walk,
  ask: AskCohortPage,
  after: string | null,
): Promise<Outcome<boolean, "unreadable">> {
  if (after === null) return ok(true);
  const page = await askPage(ask, after, 1);
  if (!page.ok) return page;
  walk.pages += 1;
  if (page.value.cost !== null) walk.cost = (walk.cost ?? 0) + page.value.cost;
  if (page.value.repository !== walk.repository)
    return failed(
      "unreadable",
      "the merged pull request listing changed repository",
    );
  const first = page.value.nodes[0];
  if (first === undefined) return ok(page.value.next === null);
  const updated = field(first, "updatedAt");
  if (!instant(updated))
    return failed("unreadable", "a merged pull request has no update time");
  return ok(parseMs(updated) < walk.stopAt);
}

type Walked =
  | { ok: true; value: Walk }
  | { ok: false; failure: Failure<"unreadable" | "foreign-cache"> }
  | {
      ok: false;
      failure: Failure<"cut">;
      cut: { walk: Walk; after: string | null };
    };

function resumeWalk(input: CohortInput, kept: CohortCache | null): Walk {
  const walk = startWalk(input.now);
  const cursor = kept?.cursor;
  if (kept === null || cursor == null) return walk;
  walk.repository = kept.repository;
  walk.carried = kept.prs;
  walk.totalListed = cursor.listed ?? 0;
  walk.pages = cursor.pages ?? 0;
  walk.cost = cursor.cost ?? null;
  if (cursor.after !== null) walk.listedAt = parseMs(kept.listedAt);
  if (cursor.refreshFrom !== undefined)
    walk.refreshFrom = parseMs(cursor.refreshFrom);
  walk.stopAt = refreshFloor(walk, input.since);
  return walk;
}

function cutWalk(walk: Walk, after: string | null, limit: number): Walked {
  return {
    ok: false,
    failure: {
      code: "cut",
      reason: `the merged pull request listing reached its bound of ${limit} pull requests before it read the full window`,
    },
    cut: { walk, after },
  };
}

/** Consume this run's remaining budget, stopping at the scan's update floor. */
async function scan(
  input: CohortInput,
  walk: Walk,
  kept: CohortCache | null,
  start: string | null,
): Promise<Walked> {
  const limit = input.limit ?? COHORT_LIMIT;
  let after = start;
  let size = input.pageSize ?? COHORT_PAGE;
  while (walk.count < limit) {
    const page = await askPage(
      input.ask,
      after,
      Math.min(size, limit - walk.count),
    );
    if (!page.ok) return page;
    const done = readPage(walk, page.value, kept, input.since);
    if (!done.ok) return done;
    if (done.value) return ok(walk);
    after = page.value.next;
    size = page.value.size;
  }
  if (after === null) return cutWalk(walk, after, limit);
  const done = await pastBound(walk, input.ask, after);
  if (!done.ok) return done;
  return done.value ? ok(walk) : cutWalk(walk, after, limit);
}

async function walkListing(
  input: CohortInput,
  cache: CohortCache | null,
): Promise<Walked> {
  const kept =
    cache !== null && reachesWindow(cache.since, input.since) ? cache : null;
  const after = kept?.cursor?.after ?? null;
  const walk = resumeWalk(input, kept);
  const read = await scan(input, walk, kept, after);
  if (!read.ok)
    return read.failure.code === "foreign-cache"
      ? walkListing(input, null)
      : read;
  if (after === null) return read;
  // Updates can move a PR ahead of a saved cursor while the scan is paused.
  // Read that interval from the head before treating the combined data as complete.
  // The forge reports whole seconds, so include the second the scan began.
  walk.refreshFrom = Math.floor(walk.listedAt / 1000) * 1000;
  walk.listedAt = input.now;
  return scan(input, walk, null, null);
}

/** The pull requests the kept listing and the walk give together, merged inside the window. */
function keptPrs(walk: Walk, since: number | null): CohortPr[] {
  const all = new Map<number, CohortPr>();
  for (const pr of [...walk.carried, ...walk.listed.values()])
    if (inWindow(pr, since, null)) all.set(pr.number, pr);
  return [...all.values()].sort((a, b) => a.number - b.number);
}

/** What to keep for the next run: the kept pull requests, and where a cut listing stopped. */
function cacheOf(
  walk: Walk,
  since: number | null,
  cursor: CohortCursor | null,
): CohortCache {
  return {
    schema: COHORT_SCHEMA,
    repository: walk.repository as string,
    since: since === null ? null : isoFromMs(since),
    listedAt: isoFromMs(walk.listedAt),
    prs: keptPrs(walk, since),
    cursor,
  };
}

/** The cohort a complete walk and the kept listing give together. */
function cohortOf(walk: Walk, input: CohortInput): Cohort {
  const { since, until } = input;
  const keep = keptPrs(walk, since);
  const prs = keep.filter((pr) => inWindow(pr, since, until));
  return {
    repository: walk.repository as string,
    defaultBranch: walk.defaultBranch,
    prs,
    listing: {
      pages: walk.pages,
      listed: walk.totalListed,
      reused: prs.filter((pr) => !walk.listed.has(pr.number)).length,
      cost: walk.cost,
      from: walk.reusing ? "previous listing" : "window",
    },
    cache: cacheOf(walk, since, null),
  };
}

/**
 * The cohort of the window `[since, until)`: what the listing reads, and what
 * the kept listing holds where this one did not reach. `cut` when the listing
 * reaches its bound first, carrying the partial listing for the next run;
 * `unreadable` when a page does not read.
 */
export async function readCohort(input: CohortInput): Promise<CohortRead> {
  const kept = parseCohortCache(input.cache);
  const walk = await walkListing(input, kept);
  if (!walk.ok) {
    if ("cut" in walk) {
      const { walk: partial, after } = walk.cut;
      if (partial.repository !== null) {
        const cache = cacheOf(partial, input.since, {
          after,
          refreshFrom:
            partial.refreshFrom === null
              ? undefined
              : isoFromMs(partial.refreshFrom),
          listed: partial.totalListed,
          pages: partial.pages,
          cost: partial.cost,
        });
        return { ok: false, failure: { ...walk.failure, cache } };
      }
      return { ok: false, failure: walk.failure };
    }
    return failed("unreadable", walk.failure.reason, walk.failure.cause);
  }
  return ok(cohortOf(walk.value, input));
}

/**
 * The forge's listing, one page at a time, through `ghCall` in the checkout
 * at `cwd`, whose repository the forge client's `{owner}` and `{repo}` name.
 */
export function askCohortPage(cwd: string): AskCohortPage {
  return (after, size) =>
    graphqlAnswer(() =>
      ghCall(
        [
          "api",
          "graphql",
          "-f",
          `query=${QUERY}`,
          "-F",
          "owner={owner}",
          "-F",
          "name={repo}",
          "-F",
          `first=${size}`,
          ...(after === null ? [] : ["-f", `after=${after}`]),
        ],
        { stderr: "pipe", env: ghRepoEnv(), cwd },
      ),
    );
}
