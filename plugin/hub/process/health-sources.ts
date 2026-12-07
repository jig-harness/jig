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
import type { BudgetWindow } from "../../shared/outbound/budget-governor.ts";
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

function readWalks(
  sqlite: HubSqlite,
  walks: readonly { job: string; cadenceMs: number }[],
): WalkDue[] {
  const rows = sqlite.db.all<{ job: string; progress: string | null }>(
    sql`select job, progress from job_leases where partition = ${DIRECTORY_PARTITION}`,
  );
  return walks.map(({ job, cadenceMs }) => {
    const row = rows.find((one) => one.job === job);
    const progress =
      row?.progress == null
        ? null
        : attempt("invalid", "", (): unknown =>
            JSON.parse(row.progress as string),
          );
    return {
      job,
      cadenceMs,
      dueAt: progress?.ok ? walkDue(progress.value, cadenceMs) : null,
    };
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
  return sqlite.db
    .all<{ source: string; at: number | null }>(
      sql`select source, max(received_at) as at from webhook_deliveries group by source order by source`,
    )
    .map(({ source, at }) => ({ source, lastAt: at }));
}

function windowShares(
  credential: string,
  windows: Readonly<Record<string, BudgetWindow | undefined>>,
): BudgetShare[] {
  return Object.entries(windows).flatMap(([window, held]) =>
    held?.limit != null && held.limit > 0 && held.remaining != null
      ? [{ credential, window, remaining: held.remaining, limit: held.limit }]
      : [],
  );
}

/** Each budget window the ledger's balances hold, by credential. */
function budgetShares(report: LedgerReport): BudgetShare[] {
  return report.balances.flatMap(({ key, record }) =>
    windowShares(key, {
      requests: record.requests,
      complexity: record.complexity,
      ...record.windows,
    }),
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

/** One part read, or the last one kept when the read fails. */
function orKept<T>(
  read: () => T,
  kept: T,
  failures: string[],
  part: string,
): T {
  const done: Outcome<T, "unavailable"> = attempt("unavailable", part, read);
  if (done.ok) return done.value;
  failures.push(part);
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
): { readonly sources: HealthSources; readonly failures: readonly string[] } {
  const failures: string[] = [];
  const { sqlite } = setup;
  const ledger = orKept(
    () => ledgerReport({ path: setup.ledger, since: now - DAY_MS, until: now }),
    null,
    failures,
    "ledger",
  );
  const usable = ledger !== null && ledger.unavailable !== true ? ledger : null;
  if (ledger !== null && usable === null) failures.push("ledger");
  return {
    failures,
    sources: {
      walks: orKept(
        () => readWalks(sqlite, setup.walks),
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
      budgets: usable === null ? kept.budgets : budgetShares(usable),
      spend:
        usable === null ? kept.spend : repositorySpend(usable, setup.baseline),
      quota: usable === null ? kept.quota : quotaSpent(usable),
    },
  };
}
