/** Authoritative reads for the hub's copy, through the governed outbound port. */
import { ok } from "../../shared/outcome.ts";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import {
  LEDGER_MARKER,
  opensWith,
} from "../../skills/drive-pr/scripts/lib/state/ledger-activity.ts";
import type { OutboundAnswer, OutboundOutcome } from "./outbound.ts";
import { parsePartition } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import type { UnitContext } from "./unit.ts";
import {
  DRIVE_ACTIVITY,
  DRIVE_ACTIVITY_ALL_AUTHORS,
  DRIVE_ACTIVITY_OBSERVED,
  issueTarget,
  PULL_READ_INCOMPLETE,
  type FactWrite,
  type HeldTarget,
  type TargetKind,
  type TargetWrite,
} from "./world-operations.ts";
import { filesFact, sameComparison } from "./world-files.ts";
import { readGitHubIssue, repositoryExtras } from "./world-repository.ts";
import {
  checkFact,
  commentFact,
  labelFact,
  pendingReview,
  linearIssueId,
  linearWrite,
  pullWrite,
  record,
  reviewFact,
  statusFact,
} from "./world-facts.ts";

export interface WorldReadTarget {
  readonly partition: string;
  readonly target: string;
  readonly kind: TargetKind;
  readonly active: boolean;
  readonly held?: HeldTarget | null;
}

export interface WorldReadAnswer {
  readonly writes: readonly TargetWrite[];
  readonly notModified: boolean;
}

export interface WorldInventoryPage {
  readonly writes: readonly TargetWrite[];
  readonly next: string | null;
}

export interface WorldReader {
  read(
    context: UnitContext,
    input: WorldReadTarget,
  ): Promise<OutboundOutcome<WorldReadAnswer>>;
  inventory(
    context: UnitContext,
    team: string,
    after: string | null,
  ): Promise<OutboundOutcome<WorldInventoryPage>>;
}

const MAX_PAGES = 100;
const MAX_TARGET_FACTS = 500;
const PAGE = 50;
const LINEAR_FIELDS = `id identifier title updatedAt priority archivedAt state { id } assignee { id } team { key }`;
const LINEAR_ISSUE = `query HubWorldIssue($id: String!) { issue(id: $id) { ${LINEAR_FIELDS} } }`;
const LINEAR_INVENTORY = `query HubWorldInventory($team: String!, $after: String) {
  issues(first: ${PAGE}, after: $after, includeArchived: true, orderBy: createdAt, filter: { team: { key: { eq: $team } } }) {
    pageInfo { hasNextPage endCursor }
    nodes { ${LINEAR_FIELDS} }
  }
}`;
/** The most closing references a details read takes; a pull request that closes more holds them as incomplete. */
const CLOSING = 100;
const THREADS = `query HubWorldThreads($owner: String!, $repo: String!, $number: Int!, $after: String, $first: Boolean!) {
  rateLimit { cost }
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: ${PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id isResolved }
      }
      closingIssuesReferences(first: ${CLOSING}) @include(if: $first) {
        pageInfo { hasNextPage }
        nodes { number repository { nameWithOwner } }
      }
    }
  }
}`;

export function pullReadHold(held: HeldTarget | undefined): string | null {
  const reason = held?.facts[PULL_READ_INCOMPLETE]?.value;
  return typeof reason === "string" ? reason : null;
}

const invalid = (reason: string) => ({
  ok: false as const,
  failure: outboundFailure("invalid", reason),
});
const FIXED_CAP = Symbol("fixed cap");
const tooMany = (reason: string) => ({
  ok: false as const,
  failure: outboundFailure("too-costly", reason, { cause: FIXED_CAP }),
});

/** A REST read that reached its page cap: the items read so far where it may be `partial`, else too costly. */
function pageCap(
  partial: boolean | undefined,
  items: unknown[],
  notModified: boolean,
) {
  return partial === true
    ? ok({ items, notModified, capped: true })
    : tooMany("the hub's REST read exceeded its page cap");
}

function connection(
  value: unknown,
): OutboundOutcome<{ nodes: unknown[]; next: string | null }> {
  const page = record(value);
  const info = record(page?.pageInfo);
  if (!Array.isArray(page?.nodes) || typeof info?.hasNextPage !== "boolean")
    return invalid(
      "the hub's GraphQL answer lacks a connection or page information",
    );
  if (
    info.hasNextPage &&
    (typeof info.endCursor !== "string" || info.endCursor === "")
  )
    return invalid("the hub's GraphQL answer lacks its next cursor");
  return ok({
    nodes: page.nodes,
    next: info.hasNextPage ? String(info.endCursor) : null,
  });
}

/**
 * The issues a pull request closes, as `closing`: each issue's number and
 * repository, and whether one page held them all; null when they do not
 * read.
 */
function closingFact(value: unknown): Omit<FactWrite, "version"> | null {
  const page = record(value);
  const more = record(page?.pageInfo)?.hasNextPage;
  if (!Array.isArray(page?.nodes) || typeof more !== "boolean") return null;
  const refs: { number: number; repository: string }[] = [];
  for (const node of page.nodes) {
    const number = record(node)?.number;
    const repository = record(record(node)?.repository)?.nameWithOwner;
    if (
      typeof number !== "number" ||
      typeof repository !== "string" ||
      repository === ""
    )
      return null;
    refs.push({ number, repository });
  }
  return { fact: "closing", value: { refs, complete: !more } };
}

/**
 * One page of a details read: each review thread with whether it is
 * resolved, the issues the pull request closes when it is the `first`,
 * and the next page's cursor.
 */
function threadPage(
  body: unknown,
  first: boolean,
  version: number,
): OutboundOutcome<{ facts: FactWrite[]; next: string | null }> {
  const pullRequest = record(record(record(body)?.repository)?.pullRequest);
  const facts: FactWrite[] = [];
  if (first) {
    const closing = closingFact(pullRequest?.closingIssuesReferences);
    if (closing === null)
      return invalid("the hub's closing references do not read");
    facts.push({ ...closing, version });
  }
  const result = connection(pullRequest?.reviewThreads);
  if (!result.ok) return result;
  for (const value of result.value.nodes) {
    const node = record(value);
    if (typeof node?.id !== "string" || typeof node.isResolved !== "boolean")
      return invalid("the hub's thread page contains an unreadable thread");
    facts.push({
      fact: `thread:${node.id}`,
      value: { resolved: node.isResolved },
      version,
    });
  }
  return ok({ facts, next: result.value.next });
}

/**
 * The REST observations a thread inventory rests on: every resource read but
 * the changed files, which no thread reads and whose patches would only
 * lengthen the fingerprint's input.
 */
function threadObservations(
  items: Record<PullResource, unknown[]>,
): Record<string, unknown[]> {
  return Object.fromEntries(
    Object.entries(items).filter(([key]) => key !== "files"),
  );
}

/**
 * A pull request's answer without what its base and head embed of their
 * repositories beyond who they are: the rest (`pushed_at`,
 * `open_issues_count`, `size`) moves with any push or issue anywhere in the
 * repository, which changes nothing of the pull request's own.
 */
function pullOwnFields(body: unknown): unknown {
  const pull = record(body);
  if (pull === null) return body;
  const side = (value: unknown) => {
    const end = record(value);
    if (end === null || !("repo" in end)) return value;
    const repo = record(end.repo);
    return {
      ...end,
      repo: repo && { id: repo.id ?? null, full_name: repo.full_name ?? null },
    };
  };
  return { ...pull, base: side(pull.base), head: side(pull.head) };
}

/** Fingerprint the REST observations on which the last thread inventory was based. */
function restFingerprint(resources: readonly unknown[]): string {
  const serialized = JSON.stringify(resources);
  let hash = 0x811c9dc5;
  for (let index = 0; index < serialized.length; index++)
    hash = Math.imul(hash ^ serialized.charCodeAt(index), 0x01000193);
  return (hash >>> 0).toString(16);
}

type PullResource =
  | "checks"
  | "labels"
  | "statuses"
  | "reviews"
  | "comments"
  | "issueComments"
  | "files";

interface PullReading {
  readonly answer: OutboundAnswer;
  readonly header: TargetWrite;
  readonly head: string;
  readonly startedAt: number;
  readonly family: {
    readonly items: Record<PullResource, unknown[]>;
    readonly notModified: boolean;
    /** Why the changed files were not read, which fails no other fact. */
    readonly filesUnread?: string | undefined;
  };
}

/**
 * Whether a failed files listing leaves the rest of its pull request's read
 * standing: a spent quota or budget would stop the later calls too, so that
 * one fails the read, which is then tried again whole.
 */
function filesAlone(code: string): boolean {
  return code !== "rate-limited" && code !== "local-contention";
}

function keepNewest(facts: Map<string, FactWrite>, fact: FactWrite): void {
  const previous = facts.get(fact.fact);
  if (previous === undefined || fact.version > previous.version)
    facts.set(fact.fact, fact);
}

function checkReadFact(
  value: unknown,
  head: string,
  startedAt: number,
): FactWrite | null {
  const check = record(value);
  if (
    check?.head_sha !== head ||
    typeof check.name !== "string" ||
    check.name === "" ||
    typeof check.status !== "string" ||
    check.status === ""
  )
    return null;
  if (
    check.conclusion !== null &&
    check.conclusion !== undefined &&
    typeof check.conclusion !== "string"
  )
    return null;
  return checkFact(check, startedAt);
}

/**
 * Adds the conversation's comments `reading` listed to `facts` when they
 * fit under the fact cap beside the rest, and their prefix to `replaces`
 * either way; when they do not fit, the copy holds none of them
 * (`commentsHeld` false), and a reader reads them on the forge. A read
 * whose other facts already pass the cap fails as too costly.
 */
function withComments(
  facts: Map<string, FactWrite>,
  reading: PullReading,
  replaces: string[],
  version: number,
): OutboundOutcome<void> {
  // Reserve the marker before accepting the other facts: every pull write
  // carries it, even when no conversation comment fits in the copy.
  if (facts.size >= MAX_TARGET_FACTS)
    return tooMany("the hub's pull request read exceeded its fact cap");
  const comments: FactWrite[] = [];
  for (const row of reading.family.items.issueComments) {
    const fact = commentFact(row);
    if (fact === null)
      return invalid(
        "the hub's pull request comments contain an unreadable row",
      );
    comments.push(fact);
  }
  const fits = facts.size + comments.length + 1 <= MAX_TARGET_FACTS;
  facts.set("commentsHeld", { fact: "commentsHeld", value: fits, version });
  replaces.push("comment:");
  if (fits) for (const fact of comments) keepNewest(facts, fact);
  return ok(undefined);
}

/** Adds an open pull request's changed files, listed at its head and base. */
function addFilesFact(
  facts: Map<string, FactWrite>,
  { header, family, head, startedAt }: PullReading,
): void {
  if (header.open?.value !== true) return;
  const unread = family.filesUnread;
  const files = filesFact(
    unread === undefined ? family.items.files : { unread },
    {
      head,
      baseRef: facts.get("baseRef")?.value ?? null,
      baseHead: facts.get("baseHead")?.value ?? null,
    },
    startedAt,
  );
  facts.set(files.fact, files);
}

function pullResourceFacts(
  reading: PullReading,
): OutboundOutcome<Map<string, FactWrite>> {
  const {
    header,
    family: { items },
    head,
    startedAt,
  } = reading;
  const facts = new Map(header.facts.map((fact) => [fact.fact, fact]));
  const readers = {
    checks: (value: unknown) => checkReadFact(value, head, startedAt),
    statuses: (value: unknown) => statusFact(value, head),
    reviews: (value: unknown) =>
      pendingReview(value) ? ("pending" as const) : reviewFact(value),
  };
  const names = ["checks", "statuses", "reviews"] as const;
  for (const name of names) {
    for (const row of items[name]) {
      const fact = readers[name](row);
      if (fact === null)
        return invalid(
          `the hub's pull request ${name} contain an unreadable row`,
        );
      if (fact !== "pending") keepNewest(facts, fact);
    }
  }
  addFilesFact(facts, reading);
  return ok(facts);
}

/**
 * The fingerprint of the REST observations a thread inventory rests on: the
 * pull request's own fields and every resource read but its changed files.
 */
function threadInventory({ answer, family }: PullReading): string {
  return restFingerprint([
    pullOwnFields(answer.body),
    threadObservations(family.items),
  ]);
}

/**
 * Whether a pull request read also reads its details (its review threads
 * and the issues it closes). An active one always does: resolving a thread
 * does not necessarily alter a REST resource. Every other one does when the
 * copy holds no thread inventory yet or one for other observations (`inventory`),
 * as a review or a comment landing makes. An answer that is not a
 * `304 Not Modified` with the same observations, as after a push elsewhere
 * in the repository or with no validator cached, reads none.
 */
function wantsDetails(input: WorldReadTarget, inventory: string): boolean {
  return (
    input.active ||
    pullReadHold(input.held ?? undefined) !== null ||
    input.held?.facts.threadInventory?.value !== inventory
  );
}

/**
 * What a details read adds beside the threads: the fingerprint of the REST
 * observations its thread inventory was based on, and for an active one the
 * review comments' fingerprint, which moves with them, whatever else moved
 * in the same read (they have no facts of their own; only an active read
 * lists them).
 */
function inventoryFacts(
  input: WorldReadTarget,
  reading: PullReading,
  inventory: string,
  version: number,
): FactWrite[] {
  const { family } = reading;
  return [
    ...(input.active
      ? [
          {
            fact: "reviewComments",
            value: restFingerprint(family.items.comments),
            version,
          },
        ]
      : []),
    {
      fact: "threadInventory",
      value: inventory,
      version,
    },
  ];
}

/** Construct a reader over the caller's ports and the configured Linear queues. */
export function worldReader(
  ports: Pick<HubPorts, "outbound" | "clock">,
  queues: readonly string[],
  ledgerMayBeActive = (body: string) => opensWith(body, LEDGER_MARKER),
): WorldReader {
  const graphql = (
    context: UnitContext,
    system: "github" | "linear",
    operation: string,
    repository: string | null,
    query: string,
    variables: Record<string, unknown>,
  ) =>
    ports.outbound.call(context, {
      system,
      operation,
      repository,
      read: true,
      method: "POST",
      path: "/graphql",
      body: { query, variables },
    });

  const rest = (context: UnitContext, repository: string, path: string) =>
    ports.outbound.call(context, {
      system: "github",
      operation: "hub.world.rest",
      repository,
      read: true,
      method: "GET",
      path,
      conditional: true,
    });

  async function pages(
    context: UnitContext,
    repository: string,
    first: string,
    wrapper?: string,
    most = MAX_PAGES,
    stopAfter?: (item: unknown) => boolean,
    partial?: boolean,
  ): Promise<
    OutboundOutcome<{ items: unknown[]; notModified: boolean; capped: boolean }>
  > {
    const items: unknown[] = [];
    let path: string | null = first;
    let notModified = true;
    const visited = new Set<string>();
    for (let page = 0; path !== null; page++) {
      if (page >= most) return pageCap(partial, items, notModified);
      if (visited.has(path))
        return invalid("the hub's REST pagination repeated a page");
      visited.add(path);
      const answer: OutboundOutcome<OutboundAnswer> = await rest(
        context,
        repository,
        path,
      );
      if (!answer.ok) return answer;
      const body =
        wrapper === undefined
          ? answer.value.body
          : record(answer.value.body)?.[wrapper];
      if (!Array.isArray(body))
        return invalid("the hub's REST page lacks its list");
      items.push(...body);
      notModified &&= answer.value.notModified;
      if (stopAfter !== undefined && body.some(stopAfter)) break;
      path = answer.value.next ?? null;
    }
    return ok({ items, notModified, capped: false });
  }

  /**
   * A pull request's review threads, each with whether it is resolved, and
   * on the first page the issues it closes (`closing`): the facts a pull
   * request's REST resources do not carry.
   */
  async function readThreads(
    context: UnitContext,
    repository: string,
    number: number,
  ): Promise<OutboundOutcome<FactWrite[]>> {
    const [owner, repo] = repository.split("/");
    const version = ports.clock.now();
    const writes: FactWrite[] = [];
    let after: string | null = null;
    const visited = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const answer = await graphql(
        context,
        "github",
        "hub.world.threads",
        repository,
        THREADS,
        {
          owner,
          repo,
          number,
          after,
          first: after === null,
        },
      );
      if (!answer.ok) return answer;
      const result = threadPage(answer.value.body, after === null, version);
      if (!result.ok) return result;
      writes.push(...result.value.facts);
      if (result.value.next === null) return ok(writes);
      if (visited.has(result.value.next))
        return invalid("the hub's thread pagination repeated a page");
      visited.add(result.value.next);
      after = result.value.next;
    }
    return tooMany("the hub's thread read exceeded its page cap");
  }

  /**
   * Why the files just listed are not kept: the pull request, read again
   * after the last page, no longer names the comparison `document` did, or
   * that read could not say. Nothing when they are.
   */
  async function movedWhileListed(
    context: UnitContext,
    repository: string,
    route: string,
    document: unknown,
  ): Promise<OutboundOutcome<string | undefined>> {
    const again = await rest(context, repository, route);
    if (!again.ok)
      return filesAlone(again.failure.code)
        ? ok(`${again.failure.code}: ${again.failure.reason}`)
        : again;
    return ok(
      sameComparison(document, again.value.body)
        ? undefined
        : "the pull request moved while its files were listed",
    );
  }

  async function pull(
    context: UnitContext,
    repository: string,
    input: WorldReadTarget,
  ): Promise<OutboundOutcome<WorldReadAnswer>> {
    const number = Number(/^pull:(\d+)$/.exec(input.target)?.[1]);
    if (!Number.isSafeInteger(number) || number < 1)
      return invalid("the hub's pull request target is invalid");
    const api = `/repos/${repository}`;
    const route = `${api}/pulls/${number}`;
    const startedAt = ports.clock.now();
    const answer = await rest(context, repository, route);
    if (!answer.ok) return answer;
    const header = pullWrite(input.target, answer.value.body, true);
    const head = record(record(answer.value.body)?.head)?.sha;
    if (
      header === null ||
      typeof head !== "string" ||
      !/^[a-f0-9]{40,64}$/i.test(head)
    )
      return invalid("the hub's pull request answer lacks its head or version");

    const resources = await pullResources(
      context,
      repository,
      number,
      head,
      header,
      answer.value.body,
    );
    const read = resources.ok
      ? await completePull(context, repository, number, input, {
          answer: answer.value,
          header,
          head,
          startedAt,
          family: resources.value,
        })
      : resources;
    if (read.ok || read.failure.cause !== FIXED_CAP) return read;
    return ok({
      writes: [
        {
          ...header,
          facts: [
            ...header.facts,
            {
              fact: PULL_READ_INCOMPLETE,
              value: read.failure.reason,
              version: startedAt,
            },
          ],
        },
      ],
      notModified: false,
    });
  }

  async function completePull(
    context: UnitContext,
    repository: string,
    number: number,
    input: WorldReadTarget,
    reading: PullReading,
  ): Promise<OutboundOutcome<WorldReadAnswer>> {
    const { items } = reading.family;
    // A host may trust a ledger from a private member whose association
    // the App sees as CONTRIBUTOR. Any ledger can tighten refreshes.
    const ledgerActive = items.issueComments.some((row) => {
      const body = record(row)?.body;
      return typeof body === "string" && ledgerMayBeActive(body);
    });
    const active =
      input.active ||
      ledgerActive ||
      items.labels.some((row) => record(row)?.name === "drive");
    if (active) {
      const comments = await pages(
        context,
        repository,
        `/repos/${repository}/pulls/${number}/comments?per_page=100`,
      );
      if (!comments.ok) return comments;
      items.comments = comments.value.items;
      reading = {
        ...reading,
        family: {
          ...reading.family,
          notModified: reading.family.notModified && comments.value.notModified,
        },
      };
    }
    return pullFacts(
      context,
      repository,
      number,
      { ...input, active },
      reading,
      ledgerActive,
    );
  }

  async function pullResources(
    context: UnitContext,
    repository: string,
    number: number,
    head: string,
    header: TargetWrite,
    document: unknown,
  ) {
    const api = `/repos/${repository}`;
    const route = `${api}/pulls/${number}`;
    const items = {
      checks: [],
      labels: [],
      statuses: [],
      reviews: [],
      comments: [],
      issueComments: [],
      files: [],
    } as Record<PullResource, unknown[]>;
    const requests: Array<{
      key: PullResource;
      path: string;
      wrapper?: string;
    }> = [
      {
        key: "checks",
        path: `${api}/commits/${head}/check-runs?per_page=100&filter=all`,
        wrapper: "check_runs",
      },
      { key: "labels", path: `${api}/issues/${number}/labels?per_page=100` },
      { key: "statuses", path: `${api}/commits/${head}/statuses?per_page=100` },
      { key: "reviews", path: `${route}/reviews?per_page=100` },
      // The conversation's comments carry the drive ledgers and the
      // follow-up markers the dispatcher reads.
      {
        key: "issueComments",
        path: `${api}/issues/${number}/comments?per_page=100`,
      },
      // An open one's changed files, which a dispatcher's serialization reads.
      ...(header.open?.value === true
        ? [{ key: "files" as const, path: `${route}/files?per_page=100` }]
        : []),
    ];
    let notModified = true;
    let filesUnread: string | undefined;
    for (const request of requests) {
      const result = await pages(
        context,
        repository,
        request.path,
        request.wrapper,
      );
      if (result.ok) {
        items[request.key] = result.value.items;
        notModified &&= result.value.notModified;
      } else if (request.key === "files" && filesAlone(result.failure.code)) {
        filesUnread = `${result.failure.code}: ${result.failure.reason}`;
        notModified = false;
      } else return result;
    }
    if (header.open?.value === true && filesUnread === undefined) {
      const moved = await movedWhileListed(
        context,
        repository,
        route,
        document,
      );
      if (!moved.ok) return moved;
      filesUnread = moved.value;
      notModified &&= filesUnread === undefined;
    }
    return ok({ items, notModified, filesUnread });
  }

  async function pullFacts(
    context: UnitContext,
    repository: string,
    number: number,
    input: WorldReadTarget,
    reading: PullReading,
    ledgerActive: boolean,
  ): Promise<OutboundOutcome<WorldReadAnswer>> {
    const { answer, header, family } = reading;
    const labelVersion = header.open?.version;
    const labels =
      labelVersion === undefined
        ? null
        : labelFact(family.items.labels, labelVersion);
    if (labels === null)
      return invalid(
        "the hub's pull request labels lack their names or version",
      );
    const gathered = pullResourceFacts(reading);
    if (!gathered.ok) return gathered;
    const facts = gathered.value;
    facts.set(labels.fact, labels);
    const driveLabel = {
      value: labels.value.includes("drive"),
      version: labels.version,
    };
    facts.set(DRIVE_ACTIVITY, {
      fact: DRIVE_ACTIVITY,
      value: ledgerActive,
      version: reading.startedAt,
    });
    facts.set(DRIVE_ACTIVITY_ALL_AUTHORS, {
      fact: DRIVE_ACTIVITY_ALL_AUTHORS,
      value: true,
      version: reading.startedAt,
    });
    facts.set(DRIVE_ACTIVITY_OBSERVED, {
      fact: DRIVE_ACTIVITY_OBSERVED,
      value: true,
      version: reading.startedAt,
    });
    facts.set(PULL_READ_INCOMPLETE, {
      fact: PULL_READ_INCOMPLETE,
      value: false,
      version: reading.startedAt,
    });
    if (facts.size >= MAX_TARGET_FACTS)
      return tooMany("the hub's pull request read exceeded its fact cap");
    const replaces = ["check:", "status:", "review:"];
    const inventory = threadInventory(reading);
    if (wantsDetails(input, inventory)) {
      const threads = await readThreads(context, repository, number);
      if (!threads.ok) return threads;
      for (const thread of threads.value) keepNewest(facts, thread);
      const version = ports.clock.now();
      for (const fact of inventoryFacts(input, reading, inventory, version))
        facts.set(fact.fact, fact);
      replaces.push("thread:");
    }
    const commented = withComments(facts, reading, replaces, ports.clock.now());
    if (!commented.ok) return commented;
    return ok({
      writes: [{ ...header, driveLabel, facts: [...facts.values()], replaces }],
      notModified: answer.notModified && family.notModified,
    });
  }

  async function repo(
    context: UnitContext,
    repository: string,
    { target, held }: WorldReadTarget,
  ): Promise<OutboundOutcome<WorldReadAnswer>> {
    const answer = await pages(
      context,
      repository,
      `/repos/${repository}/pulls?state=open&per_page=100`,
    );
    if (!answer.ok) return answer;
    const version = ports.clock.now();
    const extras = await repositoryExtras(
      { rest, pages },
      context,
      repository,
      version,
      held?.facts,
    );
    if (!extras.ok) return extras;
    const writes: TargetWrite[] = [];
    const openPulls = new Set<number>();
    for (const item of answer.value.items) {
      const number = record(item)?.number;
      if (
        typeof number !== "number" ||
        !Number.isSafeInteger(number) ||
        number < 1
      )
        return invalid(
          "the hub's repository page contains a pull without its number",
        );
      const write = pullWrite(`pull:${number}`, item);
      if (write === null)
        return invalid(
          "the hub's repository page contains a pull without its version",
        );
      // A repository inventory discovers and updates pulls but does not confirm
      // their independent checks and review facts; their target reads do that.
      if (!openPulls.has(number))
        writes.push({ ...write, markOnHeadChange: "discovered" });
      openPulls.add(number);
    }
    return ok({
      writes: [
        {
          target,
          kind: "repo",
          facts: [
            {
              fact: "openPulls",
              value: [...openPulls].sort((a, b) => a - b),
              version,
            },
            ...extras.value.facts,
          ],
        },
        ...writes,
        // A pull request both open and among the merges cannot be, but the
        // listings are read apart: the open listing's write stands.
        ...extras.value.writes.filter(
          (write) =>
            write.kind !== "pull" ||
            !openPulls.has(Number(write.target.slice("pull:".length))),
        ),
      ],
      notModified: answer.value.notModified && extras.value.notModified,
    });
  }

  async function linear(
    context: UnitContext,
    target: string,
  ): Promise<OutboundOutcome<WorldReadAnswer>> {
    const id = linearIssueId(target.slice("linear:".length));
    if (id === null || target !== issueTarget(id))
      return invalid("the hub's Linear issue target is invalid");
    const version = ports.clock.now();
    const answer = await graphql(
      context,
      "linear",
      "hub.world.issue",
      null,
      LINEAR_ISSUE,
      { id },
    );
    if (!answer.ok) return answer;
    const issue = record(answer.value.body)?.issue;
    if (issue === null) {
      return ok({
        writes: [
          {
            target,
            kind: "linear",
            facts: [],
            placement: { scope: null, departed: true, version },
          },
        ],
        notModified: false,
      });
    }
    if (linearIssueId(record(issue)?.id) !== id)
      return invalid(
        "the hub's Linear issue answer does not match the requested issue",
      );
    const write = linearWrite(target, issue, queues);
    return write === null
      ? invalid("the hub's Linear issue answer lacks its queue or version")
      : ok({ writes: [write], notModified: false });
  }

  return {
    read: (context, input) => {
      const partition = parsePartition(input.partition);
      if (
        partition.ok &&
        partition.value.kind === "directory" &&
        input.kind === "linear"
      )
        return linear(context, input.target);
      if (partition.ok && partition.value.kind === "repository") {
        if (input.kind === "pull")
          return pull(context, partition.value.repository, input);
        if (input.kind === "repo")
          return repo(context, partition.value.repository, input);
        if (input.kind === "issue")
          return readGitHubIssue(
            { rest, pages },
            context,
            partition.value.repository,
            input.target,
            ports.clock.now(),
          );
      }
      return Promise.resolve(
        invalid("the hub's target is in the wrong partition"),
      );
    },
    inventory: async (context, team, after) => {
      if (!queues.includes(team))
        return invalid("the hub does not serve this Linear queue");
      const answer = await graphql(
        context,
        "linear",
        "hub.world.inventory",
        null,
        LINEAR_INVENTORY,
        { team, after },
      );
      if (!answer.ok) return answer;
      const result = connection(record(answer.value.body)?.issues);
      if (!result.ok) return result;
      const writes: TargetWrite[] = [];
      const seen = new Set<string>();
      for (const item of result.value.nodes) {
        const id = linearIssueId(record(item)?.id);
        if (id === null || seen.has(id))
          return invalid(
            "the hub's Linear inventory contains an issue without a unique UUID",
          );
        seen.add(id);
        const write = linearWrite(issueTarget(id), item, queues);
        if (write === null || write.placement?.scope !== team)
          return invalid(
            "the hub's Linear inventory contains an issue outside its queue or without its version",
          );
        writes.push(write);
      }
      return ok({ writes, next: result.value.next });
    },
  };
}
