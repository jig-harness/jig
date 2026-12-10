/**
 * The repository facts the hub's copy keeps beside a repository's open
 * pull requests: what the dispatcher's observe phase reads of the
 * repository itself (its name and default branch), its open GitHub issues
 * for a queue kept on GitHub Issues, and its recent merges, whose comments
 * carry the follow-up markers, with the earliest merge time that listing
 * covers (`mergesSince`), each merge's time (`recentMergeTimes`) and whether
 * the listing stopped at its page cap (`mergesCapped`), all null with it.
 * Each read here is a conditional REST read
 * through the governed outbound port; an answer GitHub gives as
 * `304 Not Modified` costs no request of the primary rate limit.
 *
 * The configuration file on the default branch is not kept: reading a
 * file needs the Contents permission, which the hub's GitHub App is never
 * given, so the dispatcher reads it itself.
 *
 * | Read | Requests | GraphQL points |
 * | --- | --- | --- |
 * | The repository (`GET /repos/{r}`) | 1 | 0 |
 * | Its open issues and pull requests, 100 a page | 1 a page, at most 3 | 0 |
 * | Its open assigned issues and facet stores (`HubWorldAssignedIssues`, 50 a page) | 1 a page, at most 10 (plus 1 per 100 extra field values when an issue has > 25) | 3 a page (plus 1 per 100 extra field values) |
 * | Its recently updated closed pull requests, through the retention boundary | 1 a page, at most 10 | 0 |
 * | One GitHub issue (`HubWorldGitHubIssue`, or REST fallback without GraphQL) | 1 (plus 1 per 100 extra field values when > 25) | 1 (plus 1 per 100 extra field values; 0 on REST) |
 */
import { ok } from "../../shared/outcome.ts";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import type { OutboundAnswer, OutboundOutcome } from "./outbound.ts";
import type { UnitContext } from "./unit.ts";
import { RETENTION } from "./trimming.ts";
import {
  githubIssueWrite,
  pullWrite,
  record,
  sourceVersion,
} from "./world-facts.ts";
import {
  type GraphQLRead,
  readAssignedGitHubIssues,
  readGitHubIssueGraphQL,
  wantsAssignedIssues,
} from "./world-github-issues.ts";
import {
  githubIssueTarget,
  type FactWrite,
  type HeldFact,
  type TargetWrite,
} from "./world-operations.ts";

/** How many pages of open issues a repository read lists before it stops holding them. */
const ISSUE_PAGES = 3;

/**
 * How many pages of recently updated closed pull requests a repository read
 * lists: 1,000 updated inside the retention, enough for a repository merging
 * several hundred a week. The listing stops at the retention's start, so a
 * quieter repository reads only the pages it needs; past the cap it holds
 * what it read as a partial listing (`mergesCapped`).
 */
export const MERGE_PAGES = 10;

/** The REST and GraphQL reads a repository read goes through, from the world reader. */
export interface RepositoryReads {
  rest(
    context: UnitContext,
    repository: string,
    path: string,
  ): Promise<OutboundOutcome<OutboundAnswer>>;
  pages(
    context: UnitContext,
    repository: string,
    first: string,
    wrapper?: string,
    most?: number,
    stopAfter?: (item: unknown) => boolean,
    /** Past `most` pages, answer the items read so far as `capped` rather than fail `too-costly`. */
    partial?: boolean,
  ): Promise<
    OutboundOutcome<{ items: unknown[]; notModified: boolean; capped: boolean }>
  >;
  graphql?: GraphQLRead;
}

const invalid = (reason: string) => ({
  ok: false as const,
  failure: outboundFailure("invalid", reason),
});

/** The repository's own facts: `slug`, its name, and `defaultBranch`. */
async function ownFacts(
  reads: RepositoryReads,
  context: UnitContext,
  repository: string,
  version: number,
): Promise<OutboundOutcome<{ facts: FactWrite[]; notModified: boolean }>> {
  const answer = await reads.rest(context, repository, `/repos/${repository}`);
  if (!answer.ok) return answer;
  const body = record(answer.value.body);
  const branch = body?.default_branch;
  const slug = body?.full_name;
  if (typeof branch !== "string" || typeof slug !== "string")
    return invalid("the hub's repository answer lacks its default branch");
  return ok({
    facts: [
      { fact: "slug", value: slug, version },
      { fact: "defaultBranch", value: branch, version },
    ],
    notModified: answer.value.notModified,
  });
}

/** A write for each issue of a listing, pull requests left out, and their numbers. */
function issueWrites(
  items: readonly unknown[],
): OutboundOutcome<{ writes: TargetWrite[]; numbers: number[] }> {
  const writes: TargetWrite[] = [];
  const numbers: number[] = [];
  for (const item of items) {
    const issue = record(item);
    if (issue === null || record(issue.pull_request) !== null) continue;
    const number = issue.number;
    const write =
      typeof number === "number" && Number.isSafeInteger(number)
        ? githubIssueWrite(githubIssueTarget(number), issue)
        : null;
    if (write === null)
      return invalid(
        "the hub's issue page contains an issue without its number or version",
      );
    writes.push(write);
    numbers.push(number as number);
  }
  return ok({ writes, numbers });
}

/**
 * The repository's open issues, pull requests left out: an `issue:<n>`
 * write for each and the `openIssues` fact listing them. GitHub's issue
 * listing names open pull requests too, so a repository whose open issues
 * and pull requests together pass `ISSUE_PAGES` pages holds `openIssues`
 * as null, which tells a reader the hub does not hold its queue.
 */
async function openIssues(
  reads: RepositoryReads,
  context: UnitContext,
  repository: string,
  version: number,
): Promise<Listing> {
  const listed = await reads.pages(
    context,
    repository,
    `/repos/${repository}/issues?state=open&per_page=100`,
    undefined,
    ISSUE_PAGES,
  );
  if (!listed.ok && listed.failure.code === "too-costly")
    return ok({
      fact: { fact: "openIssues", value: null, version },
      writes: [],
      notModified: false,
    });
  if (!listed.ok) return listed;
  const issues = issueWrites(listed.value.items);
  if (!issues.ok) return issues;
  const { writes, numbers } = issues.value;
  return ok({
    fact: {
      fact: "openIssues",
      value: numbers.sort((a, b) => a - b),
      version,
    },
    writes,
    notModified: listed.value.notModified,
  });
}

/** Whether a listed pull request was updated before `since`, where the closed listing stops. */
const updatedBefore = (since: number) => (item: unknown) => {
  const updatedAt = sourceVersion(record(item)?.updated_at);
  return updatedAt !== null && updatedAt < since;
};

/**
 * The earliest merge time a closed listing of `items` covers: the
 * retention's start `since`, or for a `capped` one just after the earliest
 * update it lists, since a pull request merged later was updated later too;
 * null when a capped listing names no update time.
 */
function coveredFrom(
  items: readonly unknown[],
  capped: boolean,
  since: number,
): number | null {
  if (!capped) return since;
  const times = items.flatMap((item) => {
    const updatedAt = sourceVersion(record(item)?.updated_at);
    return updatedAt === null ? [] : [updatedAt];
  });
  return times.length === 0 ? null : Math.max(since, Math.min(...times) + 1);
}

/**
 * The pull requests merged among the recently updated closed ones, and
 * merged inside the closed-work retention (`RETENTION.closedWorkFacts`): a
 * write for each, marked to be read when first discovered so its comments
 * (and the follow-up markers in them) are held, and the `recentMerges`
 * fact listing them. A merge older than the retention is left out: the
 * trimming job would delete its target again, and each sweep would
 * re-create and re-read it. Every pull request merged at or after the
 * retention's start is listed (one merged later was updated later too), so
 * `repositoryExtras` keeps that start beside the list as `mergesSince`. A
 * listing that reaches `MERGE_PAGES` first is kept as far as it read
 * (`capped`): every pull request merged after the last listed one's update
 * time was updated after it too, so it covers the merges from just after
 * that time (`from`).
 */
async function recentMerges(
  reads: RepositoryReads,
  context: UnitContext,
  repository: string,
  version: number,
): Promise<Listing> {
  const since = version - RETENTION.closedWorkFacts;
  const answer = await reads.pages(
    context,
    repository,
    `/repos/${repository}/pulls?state=closed&sort=updated&direction=desc&per_page=100`,
    undefined,
    MERGE_PAGES,
    updatedBefore(since),
    true,
  );
  if (!answer.ok) return answer;
  const { items, capped, notModified } = answer.value;
  const merges = mergeWrites(items, since);
  if (!merges.ok) return merges;
  const from = coveredFrom(items, capped, since);
  if (from === null)
    return invalid("the hub's closed pull request page lacks its update times");
  const { writes, numbers, times } = merges.value;
  return ok({
    fact: {
      fact: "recentMerges",
      value: numbers.sort((a, b) => a - b),
      version,
    },
    times,
    capped,
    from,
    writes,
    notModified,
  });
}

/**
 * A write for each pull request of a closed listing merged since `since`,
 * marked to be read when first discovered, with its number and merge time.
 */
function mergeWrites(
  items: readonly unknown[],
  since: number,
): OutboundOutcome<{
  writes: TargetWrite[];
  numbers: number[];
  times: Record<string, number>;
}> {
  const writes: TargetWrite[] = [];
  const numbers: number[] = [];
  const times: Record<string, number> = {};
  for (const item of items) {
    const pull = record(item);
    const number = pull?.number;
    const mergedAt = sourceVersion(pull?.merged_at);
    if (mergedAt === null || mergedAt < since) continue;
    if (
      typeof number !== "number" ||
      !Number.isSafeInteger(number) ||
      number < 1
    )
      return invalid("the hub's closed pull request page lacks a number");
    const write = pullWrite(`pull:${number}`, pull);
    if (write === null)
      return invalid("the hub's closed pull request page lacks a version");
    writes.push({ ...write, markOnHeadChange: "discovered" });
    numbers.push(number);
    times[String(number)] = mergedAt;
  }
  return ok({ writes, numbers, times });
}

/** One listing of a repository read: its fact and the writes of what it lists. */
type Listing = OutboundOutcome<{
  fact: FactWrite;
  /** The merge listing's merge times, by pull request number. */
  times?: Record<string, number>;
  /** Whether the merge listing stopped at its page cap. */
  capped?: boolean;
  /** The earliest merge time the merge listing covers. */
  from?: number;
  writes: TargetWrite[];
  notModified: boolean;
}>;

/**
 * A listing as the repository read keeps it: a failed one holds its fact
 * as null, which tells a reader the hub does not hold it, so the rest of
 * the read stands; a rate limit or a refused credential still fails the
 * read, which waits before it asks again.
 */
function heldListing(listing: Listing, fact: string, version: number): Listing {
  // A malformed response is not a temporary absence of an inventory.  Keep
  // it observable so a schema change cannot quietly erase a queue.
  if (!listing.ok && listing.failure.code === "invalid") return listing;
  if (
    listing.ok ||
    listing.failure.code === "rate-limited" ||
    listing.failure.code === "unauthorized"
  )
    return listing;
  return ok({
    fact: { fact, value: null, version },
    writes: [],
    notModified: false,
  });
}

/** Whether two merge time records name the same merges at the same times. */
function sameTimes(
  held: unknown,
  times: Readonly<Record<string, number>>,
): boolean {
  const was = record(held);
  const names = Object.keys(times);
  return (
    was !== null &&
    Object.keys(was).length === names.length &&
    names.every((name) => was[name] === times[name])
  );
}

/**
 * The earliest merge time a merge listing from the retention's start
 * (`since`) covers. It reaches back to the start the copy holds (`held`)
 * when the read that confirmed it came at or after `since` and listed the
 * same merges at the same times: a merge between the two starts would have
 * happened before that read, which listed it, so this listing would name it
 * too. An unchanged repository then keeps an unchanged start while the
 * clock moves the retention's; one merge more or one aged out moves it.
 */
function coveredSince(
  since: number,
  numbers: unknown,
  times: Readonly<Record<string, number>>,
  held: Readonly<Record<string, HeldFact>> | undefined,
): number {
  const start = held?.mergesSince;
  const merges = held?.recentMerges;
  const at = held?.recentMergeTimes;
  const confirmed = start?.confirmedAt;
  const kept =
    typeof start?.value === "number" &&
    start.value <= since &&
    typeof confirmed === "number" &&
    confirmed >= since &&
    merges?.confirmedAt === confirmed &&
    at?.confirmedAt === confirmed &&
    JSON.stringify(merges.value) === JSON.stringify(numbers) &&
    sameTimes(at.value, times);
  return kept ? start.value : since;
}

type ListingValue = Extract<Listing, { readonly ok: true }>["value"];

/**
 * The earliest merge time the listing covers: a partial listing names its own
 * start, and a complete one is measured against the held watcher's times.
 */
function mergesFrom(
  listing: ListingValue,
  version: number,
  held: Readonly<Record<string, HeldFact>> | undefined,
): number {
  const since = version - RETENTION.closedWorkFacts;
  return listing.capped
    ? (listing.from ?? since)
    : coveredSince(since, listing.fact.value, listing.times ?? {}, held);
}

/**
 * The merge coverage facts a repository read writes with a listing: a reader
 * whose window starts earlier reads the forge's listing instead, and one whose
 * window starts later skips the merges before it, which the trimming job may
 * already have removed.
 */
function coverageFacts(
  listing: ListingValue,
  from: number,
  version: number,
): FactWrite[] {
  const listed = listing.fact.value !== null;
  return [
    { fact: "mergesSince", value: listed ? from : null, version },
    {
      fact: "recentMergeTimes",
      value: listed ? (listing.times ?? {}) : null,
      version,
    },
    {
      fact: "mergesCapped",
      value: listed ? (listing.capped ?? false) : null,
      version,
    },
  ];
}

interface AssignedExtras {
  readonly facts: FactWrite[];
  readonly writes: TargetWrite[];
}

async function assignedExtras(
  reads: RepositoryReads,
  context: UnitContext,
  repository: string,
  version: number,
  held: Readonly<Record<string, HeldFact>> | undefined,
  restNotModified: boolean,
  swept: boolean,
): Promise<OutboundOutcome<AssignedExtras> | null> {
  if (
    reads.graphql === undefined ||
    !wantsAssignedIssues(held, restNotModified, version, swept)
  )
    return null;
  const assigned = await readAssignedGitHubIssues(
    reads.graphql,
    context,
    repository,
    version,
  );
  if (!assigned.ok) return assigned;
  return ok({ facts: assigned.value.facts, writes: assigned.value.writes });
}

/** What a repository read adds beside its open pull requests: the repository's facts and the writes of its issues and merges. */
export async function repositoryExtras(
  reads: RepositoryReads,
  context: UnitContext,
  repository: string,
  version: number,
  held?: Readonly<Record<string, HeldFact>>,
  swept = false,
): Promise<
  OutboundOutcome<{
    facts: FactWrite[];
    writes: TargetWrite[];
    notModified: boolean;
  }>
> {
  const own = await ownFacts(reads, context, repository, version);
  if (!own.ok) return own;
  const issues = heldListing(
    await openIssues(reads, context, repository, version),
    "openIssues",
    version,
  );
  if (!issues.ok) return issues;
  const merges = heldListing(
    await recentMerges(reads, context, repository, version),
    "recentMerges",
    version,
  );
  if (!merges.ok) return merges;
  const covered = coverageFacts(
    merges.value,
    mergesFrom(merges.value, version, held),
    version,
  );
  const restNotModified =
    own.value.notModified &&
    issues.value.notModified &&
    merges.value.notModified;
  const assigned = await assignedExtras(
    reads,
    context,
    repository,
    version,
    held,
    restNotModified,
    swept,
  );
  if (assigned !== null && !assigned.ok) return assigned;
  const assignedFacts = assigned === null ? [] : assigned.value.facts;
  const assignedWrites = assigned === null ? [] : assigned.value.writes;
  const assignedTargets = new Set(assignedWrites.map((write) => write.target));
  return ok({
    facts: [
      ...own.value.facts,
      issues.value.fact,
      merges.value.fact,
      ...covered,
      ...assignedFacts,
    ],
    writes: [
      ...(issues.value.notModified && assignedWrites.length === 0
        ? []
        : issues.value.writes.filter(
            (write) => !assignedTargets.has(write.target),
          )),
      ...assignedWrites,
      ...merges.value.writes,
    ],
    notModified: restNotModified && assignedFacts.length === 0,
  });
}

/**
 * Whether an issue answer names another issue than the one asked for.
 * GitHub answers a transferred issue's old address with the issue where it
 * now is, in another repository and under another number: the one asked
 * for is gone from this repository. A malformed answer is not this case.
 */
function isAnotherIssue(
  body: unknown,
  repository: string,
  number: number,
): boolean {
  const issue = record(body);
  const url = issue?.repository_url;
  return (
    (typeof issue?.number === "number" && issue.number !== number) ||
    (typeof url === "string" &&
      !url.toLowerCase().endsWith(`/repos/${repository.toLowerCase()}`))
  );
}

/** One GitHub issue read on its own: its facts, or closed when it is gone. */
export async function readGitHubIssue(
  reads: RepositoryReads,
  context: UnitContext,
  repository: string,
  target: string,
  version: number,
): Promise<OutboundOutcome<{ writes: TargetWrite[]; notModified: boolean }>> {
  if (reads.graphql !== undefined)
    return readGitHubIssueGraphQL(
      reads.graphql,
      context,
      repository,
      target,
      version,
    );
  const number = Number(/^issue:(\d+)$/.exec(target)?.[1]);
  if (!Number.isSafeInteger(number) || number < 1)
    return invalid("the hub's issue target is invalid");
  // GitHub redirects renamed repositories. Resolve the requested spelling to
  // its canonical identity before comparing a returned issue's repository.
  const own = await ownFacts(reads, context, repository, version);
  if (!own.ok) return own;
  const canonical = own.value.facts.find((fact) => fact.fact === "slug")?.value;
  if (typeof canonical !== "string")
    return invalid("the hub's repository answer lacks its canonical name");
  const answer = await reads.rest(
    context,
    repository,
    `/repos/${repository}/issues/${number}`,
  );
  const gone =
    (!answer.ok && answer.failure.code === "not-found") ||
    (answer.ok && isAnotherIssue(answer.value.body, canonical, number));
  if (gone)
    return ok({
      writes: [
        { target, kind: "issue", facts: [], open: { value: false, version } },
      ],
      notModified: false,
    });
  if (!answer.ok) return answer;
  const write = githubIssueWrite(target, answer.value.body);
  return write === null
    ? invalid("the hub's issue answer is a pull request or lacks its version")
    : ok({ writes: [write], notModified: answer.value.notModified });
}
