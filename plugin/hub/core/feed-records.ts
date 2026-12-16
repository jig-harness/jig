/**
 * The `/feed` operations that read stored records rather than projections
 * (`feed-routes.ts`): the outcome log's rows, one tick's receipt, and the
 * thread of a pull request or an item. Each stored row is cut to the viewer's
 * grant (`feed-scope.ts`) before anything is counted or folded from it.
 */
import { ok, type Outcome } from "../../shared/outcome.ts";
import {
  type FeedRouteOptions,
  loadFeedContext,
  type ResolvedHost,
} from "./feed-context.ts";
import { foldThreadEntries, type StampedThreadRow } from "./feed-fold.ts";
import { grantAllows, type ViewerGrant } from "./feed-grants.ts";
import {
  type HostOutcomeRow,
  readHostOutcomes,
  readHostReceipt,
  readHostThreadRecords,
} from "./feed-operations.ts";
import {
  readsThreadItem,
  scopeOutcome,
  scopeThreadRow,
  seesFleet,
} from "./feed-scope.ts";
import {
  failFeed,
  okFeed,
  optionalBoundedLimit,
  optionalText,
  optionalWholeNumber,
  parseJsonBody,
} from "./feed-wire.ts";
import { repoSlug } from "./host-wire.ts";
import { hostPartition } from "./partitions.ts";
import type { HubResponse } from "./serving.ts";
import type { UnitContext } from "./unit.ts";

const MAX_LOG_ROWS = 5_000;
const DEFAULT_LOG_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_THREAD_RECORDS_PER_HOST = 1_000;
const DEFAULT_THREAD_LIMIT = 200;

interface CollectedOutcome {
  readonly reportedAt: number;
  readonly row: Record<string, unknown>;
}

/** The repositories a log read narrows to; `null` reads every one. */
function readRepositories(
  grant: ViewerGrant,
  repoFilter: string | null,
): readonly string[] | null {
  if (repoFilter !== null) return [repoFilter];
  return grant.repositories === "all" ? null : grant.repositories;
}

/** One stored row as the viewer reads it, stamped with its host; `null` when the grant does not cover it. */
function readableOutcome(
  grant: ViewerGrant,
  host: ResolvedHost,
  item: HostOutcomeRow,
): CollectedOutcome | null {
  const obj = grantAllows(grant, item.repository)
    ? parseJsonBody(item.body)
    : null;
  if (obj === null) return null;
  const { host: id, request } = host.enrollment;
  const place = {
    host: id,
    repository: item.repository,
    revision: item.revision,
  };
  const row = scopeOutcome(grant, place, obj);
  return row === null
    ? null
    : {
        reportedAt: item.reportedAt,
        row: { ...row, host: id, hostName: request.name },
      };
}

/** The most raw outcome rows one host's scan reads before it stops looking for visible ones. */
const MAX_SCAN_ROWS = 50_000;
/** The raw outcome rows one page of the visibility scan reads. */
const SCAN_PAGE = 200;

/** Adds the readable rows of one page to `out`. */
function collectVisiblePage(
  grant: ViewerGrant,
  host: ResolvedHost,
  items: readonly HostOutcomeRow[],
  repoFilter: string | null,
  out: CollectedOutcome[],
): void {
  for (const item of items) {
    if (repoFilter !== null && item.repository !== repoFilter) continue;
    const row = readableOutcome(grant, host, item);
    if (row !== null) out.push(row);
  }
}

async function collectOutcomesForHost(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  host: ResolvedHost,
  query: {
    readonly fromMs: number;
    readonly toMs: number;
    readonly limit: number;
    readonly repoFilter: string | null;
  },
): Promise<Outcome<{ rows: CollectedOutcome[]; full: boolean }>> {
  // Filter by visibility before the public result limit applies: page through
  // the host's rows until one more visible row than the limit is found or a
  // separate bounded scan is spent, so withheld rows never evict visible ones.
  const repositories = readRepositories(grant, query.repoFilter);
  const out: CollectedOutcome[] = [];
  let offset = 0;
  let scanned = 0;
  let full = false;
  for (;;) {
    const pageSize = Math.min(SCAN_PAGE, MAX_SCAN_ROWS - scanned);
    if (pageSize <= 0) {
      full = true;
      break;
    }
    const rows = await options.ports.storage.run(
      context,
      hostPartition(host.enrollment.host),
      readHostOutcomes,
      {
        fromMs: query.fromMs,
        toMs: query.toMs,
        limit: pageSize,
        offset,
        ...(repositories === null ? {} : { repositories }),
      },
    );
    if (!rows.ok) return rows;
    scanned += rows.value.length;
    collectVisiblePage(grant, host, rows.value, query.repoFilter, out);
    if (out.length > query.limit) {
      full = true;
      out.length = query.limit + 1;
      break;
    }
    if (rows.value.length < pageSize) break;
    offset += rows.value.length;
    if (scanned >= MAX_SCAN_ROWS) {
      full = true;
      break;
    }
  }
  return ok({ rows: out, full });
}

export async function handleLogRows(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  params: Record<string, unknown>,
): Promise<Outcome<HubResponse>> {
  const nowMs = options.ports.clock.now();
  const toMs = optionalWholeNumber(params.toMs, nowMs);
  const fromMs = optionalWholeNumber(
    params.fromMs,
    toMs - DEFAULT_LOG_WINDOW_MS,
  );
  const limit = optionalBoundedLimit(params.limit, MAX_LOG_ROWS, MAX_LOG_ROWS);
  const hostFilter = optionalText(params.host);
  const rawRepo = optionalText(params.repo);
  const repoFilter = rawRepo === null ? null : rawRepo.toLowerCase();

  // Who it was filtered for, so a reader can tell a withheld fact from one no row records.
  const viewer = { id: grant.viewer, repositories: grant.repositories };
  if (repoFilter !== null && !grantAllows(grant, repoFilter))
    return ok(okFeed({ viewer, rows: [], total: 0, truncated: false }));

  const ctx = await loadFeedContext(options, context, grant);
  if (!ctx.ok) return ctx;

  const collected: CollectedOutcome[] = [];
  let full = false;
  for (const host of ctx.value.hosts) {
    if (hostFilter !== null && host.enrollment.host !== hostFilter) continue;
    const rows = await collectOutcomesForHost(options, context, grant, host, {
      fromMs,
      toMs,
      limit,
      repoFilter,
    });
    if (!rows.ok) return rows;
    collected.push(...rows.value.rows);
    full ||= rows.value.full;
  }

  collected.sort((a, b) => {
    const aAt = typeof a.row.at === "string" ? a.row.at : "";
    const bAt = typeof b.row.at === "string" ? b.row.at : "";
    return bAt.localeCompare(aAt) || b.reportedAt - a.reportedAt;
  });

  return ok(
    okFeed({
      viewer,
      rows: collected.slice(0, limit).map((c) => c.row),
      total: collected.length,
      truncated: full || collected.length > limit,
    }),
  );
}

interface ReceiptAccum {
  startedAt: string | undefined;
  finishedAt: string | undefined;
  completed: boolean;
  apply: boolean;
  exitStatus: number;
  release: string | undefined;
  readonly repos: unknown[];
}

/** The first part that says a text wins; a later one only fills a gap. */
function firstText(held: string | undefined, value: unknown): typeof held {
  return held ?? optionalText(value) ?? undefined;
}

function mergeReceiptPart(
  accum: ReceiptAccum,
  obj: Record<string, unknown>,
): void {
  accum.startedAt = firstText(accum.startedAt, obj.startedAt);
  accum.finishedAt = firstText(accum.finishedAt, obj.finishedAt);
  accum.release = firstText(accum.release, obj.release);
  if (obj.completed === false) accum.completed = false;
  if (obj.apply === true) accum.apply = true;
  if (typeof obj.exitStatus === "number" && obj.exitStatus !== 0)
    accum.exitStatus = obj.exitStatus;
  if (obj.repo !== undefined) accum.repos.push(obj.repo);
}

function assembleReceiptAnswer(
  host: ResolvedHost,
  runId: string,
  allowed: readonly { readonly body: string }[],
): Record<string, unknown> | null {
  const accum: ReceiptAccum = {
    startedAt: undefined,
    finishedAt: undefined,
    completed: true,
    apply: false,
    exitStatus: 0,
    release: undefined,
    repos: [],
  };
  let parsedParts = 0;
  for (const item of allowed) {
    const obj = parseJsonBody(item.body);
    if (obj !== null) {
      parsedParts += 1;
      mergeReceiptPart(accum, obj);
    }
  }
  if (parsedParts === 0) return null;
  return {
    host: host.enrollment.host,
    hostName: host.enrollment.request.name,
    runId,
    startedAt: accum.startedAt ?? "",
    finishedAt: accum.finishedAt ?? "",
    completed: accum.completed,
    apply: accum.apply,
    exitStatus: accum.exitStatus,
    ...(accum.release === undefined ? {} : { release: accum.release }),
    repos: accum.repos,
  };
}

/** The run a receipt request names, or why it is turned away before any read. */
function parseReceiptQuery(
  grant: ViewerGrant,
  params: Record<string, unknown>,
): { readonly runId: string } | HubResponse {
  const runId = optionalText(params.run);
  if (runId === null)
    return failFeed(
      400,
      "invalid-params",
      "receipt.get requires a non-empty run",
    );
  return seesFleet(grant)
    ? { runId }
    : failFeed(
        403,
        "receipt-refused",
        "a receipt says how a host ran, so only a viewer granted `all` reads one",
      );
}

export async function handleReceiptGet(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  params: Record<string, unknown>,
): Promise<Outcome<HubResponse>> {
  const query = parseReceiptQuery(grant, params);
  if ("status" in query) return ok(query);
  const { runId } = query;
  const hostFilter = optionalText(params.host);
  const ctx = await loadFeedContext(options, context, grant);
  if (!ctx.ok) return ctx;

  for (const host of ctx.value.hosts) {
    if (hostFilter !== null && host.enrollment.host !== hostFilter) continue;
    const rows = await options.ports.storage.run(
      context,
      hostPartition(host.enrollment.host),
      readHostReceipt,
      { runId },
    );
    if (!rows.ok) return rows;
    const allowed = rows.value.filter((r) => grantAllows(grant, r.repository));
    if (allowed.length === 0) continue;
    const assembled = assembleReceiptAnswer(host, runId, allowed);
    if (assembled === null) continue;
    return ok(okFeed(assembled));
  }

  return ok(
    failFeed(404, "no-receipt", `no receipt ${runId} is held for this viewer`),
  );
}

interface ParsedThreadQuery {
  readonly repo: string;
  readonly pr: number | null;
  readonly item: string | null;
  readonly limit: number;
  readonly hostFilter: string | null;
}

function pullNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function parseThreadQuery(
  grant: ViewerGrant,
  params: Record<string, unknown>,
): ParsedThreadQuery | HubResponse {
  const repo = typeof params.repo === "string" ? repoSlug(params.repo) : null;
  if (repo === null)
    return failFeed(
      400,
      "invalid-params",
      "thread.get requires a valid owner/name repo",
    );
  if (!grantAllows(grant, repo))
    return failFeed(
      403,
      "repository-refused",
      `this viewer's grant does not cover ${repo}`,
    );
  const pr = pullNumber(params.pr);
  const item = optionalText(params.item);
  if (item !== null && !readsThreadItem(grant, item))
    return failFeed(
      403,
      "repository-refused",
      `this viewer's grant does not cover ${item}`,
    );
  if (pr === null && item === null)
    return failFeed(400, "invalid-params", "thread.get requires pr or item");
  return {
    repo,
    pr,
    item,
    limit: optionalBoundedLimit(
      params.limit,
      DEFAULT_THREAD_LIMIT,
      MAX_THREAD_RECORDS_PER_HOST,
    ),
    hostFilter: optionalText(params.host),
  };
}

/** One host's stored rows for a thread, each cut to the grant; none from a host the query or its scope leaves out. */
async function threadRowsOf(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  host: ResolvedHost,
  query: ParsedThreadQuery,
): Promise<Outcome<StampedThreadRow[]>> {
  const { host: id, request } = host.enrollment;
  const asked = query.hostFilter === null || query.hostFilter === id;
  if (host.active === null || !asked || !host.repositories.includes(query.repo))
    return ok([]);
  const read = await options.ports.storage.run(
    context,
    hostPartition(id),
    readHostThreadRecords,
    {
      incarnation: host.active.incarnation,
      repository: query.repo,
      limit: MAX_THREAD_RECORDS_PER_HOST,
    },
  );
  if (!read.ok) return read;
  return ok(
    read.value.flatMap((stored) => {
      const stamped = { ...stored, host: id, hostName: request.name };
      const row = scopeThreadRow(grant, query.repo, stamped);
      return row === null ? [] : [row];
    }),
  );
}

export async function handleThreadGet(
  options: FeedRouteOptions,
  context: UnitContext,
  grant: ViewerGrant,
  params: Record<string, unknown>,
): Promise<Outcome<HubResponse>> {
  const query = parseThreadQuery(grant, params);
  if ("status" in query) return ok(query);

  const ctx = await loadFeedContext(options, context, grant);
  if (!ctx.ok) return ctx;

  const rows: StampedThreadRow[] = [];
  for (const host of ctx.value.hosts) {
    const read = await threadRowsOf(options, context, grant, host, query);
    if (!read.ok) return read;
    rows.push(...read.value);
  }

  const allEntries = foldThreadEntries(rows, {
    pr: query.pr,
    item: query.item,
  });
  const truncated = allEntries.length > query.limit;
  const entries = truncated
    ? allEntries.slice(allEntries.length - query.limit)
    : allEntries;
  return ok(
    okFeed({
      repo: query.repo,
      pr: query.pr,
      item: query.item,
      entries,
      truncated,
    }),
  );
}
