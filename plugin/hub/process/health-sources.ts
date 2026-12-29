/**
 * What `health` reads beyond the metric windows, gathered by the serve
 * process from its database and its outbound cost ledger: when each walk
 * over the world view is due, each enrolled host's newest report, each
 * webhook source's newest delivery, each budget's remaining share and the
 * hub's GitHub spend per repository over the trailing day. A read that
 * fails keeps what the last read found, and says so with an event.
 */
import type {
  BudgetShare,
  RepositorySpend,
  WalkDue,
} from "../core/health-thresholds.ts";
import type { HostFeed, SourceFeed } from "../core/health.ts";
import { DIRECTORY_PARTITION, hostPartition } from "../core/partitions.ts";
import {
  type BudgetWindow,
  windowHolds,
} from "../../shared/outbound/budget-governor.ts";
import {
  type LedgerReport,
  ledgerReport,
} from "../../shared/outbound/ledger.ts";
import { attempt, type Outcome } from "../../shared/outcome.ts";
import { sql } from "../../shared/vendor/drizzle.mjs";
import type { HubSqlite } from "./sqlite.ts";

const DAY_MS = 24 * 60 * 60_000;
/** How often a host reports: the dispatcher's tick, and the same again as its grace. */
const HOST_REPORT_CADENCE_MS = 5 * 60_000;

export interface HealthSources {
  readonly walks: readonly WalkDue[];
  readonly hosts: readonly HostFeed[];
  readonly sources: readonly SourceFeed[];
  readonly budgets: readonly BudgetShare[];
  readonly spend: readonly RepositorySpend[];
  /** The 24-hour spend per credential, repository and operation, for `hub_quota_spent`. */
  readonly quota: readonly QuotaSpent[];
}

export interface QuotaSpent {
  readonly credential: string;
  readonly repository: string;
  readonly operation: string;
  readonly unit: string;
  readonly spent: number;
}

export const NO_SOURCES: HealthSources = {
  walks: [],
  hosts: [],
  sources: [],
  budgets: [],
  spend: [],
  quota: [],
};

/** When a walk is due to be done, from the progress its job stored. */
function walkDue(progress: unknown, cadenceMs: number): number | null {
  if (typeof progress !== "object" || progress === null) return null;
  const held = progress as {
    phase?: unknown;
    nextAt?: unknown;
    startedAt?: unknown;
  };
  if (held.phase === "idle" && typeof held.nextAt === "number")
    return held.nextAt;
  return typeof held.startedAt === "number" ? held.startedAt + cadenceMs : null;
}

/**
 * When each walk is due, from its job's stored progress. A progress that
 * does not parse, or parses without a usable phase timestamp, keeps the
 * walk's last reading, `kept`, and is named in `failures`, so the
 * lateness row is never judged on nothing in silence.
 */
function readWalks(
  sqlite: HubSqlite,
  walks: readonly { job: string; cadenceMs: number }[],
  kept: readonly WalkDue[],
  failures: SourceFailure[],
): WalkDue[] {
  const rows = sqlite.db.all<{ job: string; progress: string | null }>(
    sql`select job, progress from job_leases where partition = ${DIRECTORY_PARTITION}`,
  );
  return walks.map(({ job, cadenceMs }) => {
    const row = rows.find((one) => one.job === job);
    if (row?.progress == null) return { job, cadenceMs, dueAt: null };
    const progress = attempt(
      "invalid",
      `the progress of ${job} does not parse`,
      (): unknown => JSON.parse(row.progress as string),
    );
    const lastRead = () =>
      kept.find((walk) => walk.job === job) ?? { job, cadenceMs, dueAt: null };
    if (!progress.ok) {
      failures.push({ part: "walks", reason: progress.failure.reason });
      return lastRead();
    }
    const dueAt = walkDue(progress.value, cadenceMs);
    if (dueAt === null) {
      failures.push({
        part: "walks",
        reason: `the progress of ${job} names no due time`,
      });
      return lastRead();
    }
    return { job, cadenceMs, dueAt };
  });
}

function readHosts(sqlite: HubSqlite): HostFeed[] {
  const prefix = hostPartition("");
  return sqlite.db
    .all<{ host: string; at: number | null }>(
      sql`select e.host as host,
        (select max(r.reported_at) from hub_reports r
          where r.partition = ${prefix} || e.host and r.body is not null) as at
        from hub_enrollments e
        where e.partition = ${DIRECTORY_PARTITION} and e.revoked_at is null
        order by e.host`,
    )
    .map(({ host, at }) => ({
      host,
      lastReportAt: at,
      cadenceMs: HOST_REPORT_CADENCE_MS,
      graceMs: HOST_REPORT_CADENCE_MS,
    }));
}

function readSources(sqlite: HubSqlite): SourceFeed[] {
  // Loose index scan over `webhook_deliveries_source_received (source, received_at)`
  // so distinct webhook sources take O(log N) seeks instead of scanning 7 days of rows.
  return sqlite.db
    .all<{ source: string; at: number | null }>(
      sql`with recursive sources(source) as (
        select min(source) from webhook_deliveries
        union all
        select (select min(source) from webhook_deliveries where source > sources.source)
        from sources
        where sources.source is not null
      )
      select source,
        (select max(received_at) from webhook_deliveries where source = sources.source) as at
      from sources
      where source is not null`,
    )
    .map(({ source, at }) => ({ source, lastAt: at }));
}

/**
 * What a window holds at `now`, as the budget governor counts it: full once
 * its reset has passed, and for a window that refills continuously, its
 * last reading plus what has refilled since, up to its limit.
 */
function heldNow(
  held: BudgetWindow,
  observedAt: number,
  now: number,
): number | null {
  if (held.limit !== null && held.resetAt !== null && held.resetAt <= now)
    return held.limit;
  return windowHolds(held, observedAt, now);
}

function windowShares(
  credential: string,
  windows: Readonly<Record<string, BudgetWindow | undefined>>,
  observedAt: number,
  now: number,
): BudgetShare[] {
  return Object.entries(windows).flatMap(([window, held]) => {
    if (held?.limit == null || held.limit <= 0) return [];
    const remaining = heldNow(held, observedAt, now);
    return remaining === null
      ? []
      : [{ credential, window, remaining, limit: held.limit }];
  });
}

/** Each budget window the ledger's balances hold at `now`, by credential. */
export function budgetShares(
  report: Pick<LedgerReport, "balances">,
  now: number,
): BudgetShare[] {
  return report.balances.flatMap(({ key, record }) =>
    windowShares(
      key,
      {
        requests: record.requests,
        complexity: record.complexity,
        ...record.windows,
      },
      record.observedAt,
      now,
    ),
  );
}

/** The hub's GitHub requests per repository over the report's span, against `baseline`. */
function repositorySpend(
  report: LedgerReport,
  baseline: Readonly<Record<string, number>>,
): RepositorySpend[] {
  const spent = new Map<string, number>();
  for (const row of report.rows) {
    if (row.system !== "github") continue;
    for (const part of row.repositories ?? [])
      spent.set(
        part.repository,
        (spent.get(part.repository) ?? 0) + part.requests,
      );
  }
  for (const repository of Object.keys(baseline))
    if (!spent.has(repository)) spent.set(repository, 0);
  return [...spent]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([repository, requests]) => ({
      repository,
      requests,
      baseline: baseline[repository] ?? null,
    }));
}

/** The report's spend per credential, repository and operation. */
function quotaSpent(report: LedgerReport): QuotaSpent[] {
  const spent = new Map<string, QuotaSpent>();
  const add = (entry: QuotaSpent) => {
    const key = JSON.stringify([
      entry.credential,
      entry.repository,
      entry.operation,
      entry.unit,
    ]);
    const held = spent.get(key);
    spent.set(
      key,
      held === undefined ? entry : { ...held, spent: held.spent + entry.spent },
    );
  };
  for (const row of report.rows) {
    const parts = row.repositories ?? [];
    for (const part of parts)
      add({
        credential: row.credential,
        repository: part.repository,
        operation: row.operation,
        unit: row.unit,
        spent: part.cost,
      });
    const rest = row.cost - parts.reduce((total, part) => total + part.cost, 0);
    if (rest > 0 || parts.length === 0)
      add({
        credential: row.credential,
        repository: "none",
        operation: row.operation,
        unit: row.unit,
        spent: Math.max(0, rest),
      });
  }
  return [...spent.values()];
}

/** A part of the sources that kept its last reading, and why. */
export interface SourceFailure {
  readonly part: string;
  readonly reason: string;
}

/** One part read, or the last one kept when the read fails. */
function orKept<T>(
  read: () => T,
  kept: T,
  failures: SourceFailure[],
  part: string,
): T {
  const done: Outcome<T, "unavailable"> = attempt(
    "unavailable",
    `cannot read the ${part}`,
    read,
  );
  if (done.ok) return done.value;
  failures.push({ part, reason: done.failure.reason });
  return kept;
}

export interface SourcesSetup {
  readonly sqlite: HubSqlite;
  /** The hub's outbound cost ledger file. */
  readonly ledger: string;
  readonly baseline: Readonly<Record<string, number>>;
  readonly walks: readonly { job: string; cadenceMs: number }[];
}

/** Reads every source again; `failures` names each part that kept its last value. */
export function readHealthSources(
  setup: SourcesSetup,
  kept: HealthSources,
  now: number,
): {
  readonly sources: HealthSources;
  readonly failures: readonly SourceFailure[];
} {
  const failures: SourceFailure[] = [];
  const { sqlite } = setup;
  const ledger = orKept(
    () => ledgerReport({ path: setup.ledger, since: now - DAY_MS, until: now }),
    null,
    failures,
    "ledger",
  );
  const usable = ledger !== null && ledger.unavailable !== true ? ledger : null;
  if (ledger !== null && usable === null)
    failures.push({
      part: "ledger",
      reason: "the outbound cost ledger cannot be opened",
    });
  return {
    failures,
    sources: {
      walks: orKept(
        () => readWalks(sqlite, setup.walks, kept.walks, failures),
        kept.walks,
        failures,
        "walks",
      ),
      hosts: orKept(() => readHosts(sqlite), kept.hosts, failures, "hosts"),
      sources: orKept(
        () => readSources(sqlite),
        kept.sources,
        failures,
        "sources",
      ),
      budgets: usable === null ? kept.budgets : budgetShares(usable, now),
      spend:
        usable === null ? kept.spend : repositorySpend(usable, setup.baseline),
      quota: usable === null ? kept.quota : quotaSpent(usable),
    },
  };
}
