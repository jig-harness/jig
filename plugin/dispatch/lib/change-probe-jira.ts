/** A Jira-only timer reads each native scope once and wakes all of its repositories. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Clock, systemClock } from "../../shared/clock.ts";
import { errnoCode } from "../../shared/errors.ts";
import { isRecord } from "../../shared/guards.ts";
import { failureOf } from "../../shared/outbound/failure.ts";
import type { BudgetWindow } from "../../shared/outbound/budget.ts";
import {
  DEFAULT_PROBE_SHARE,
  effectiveProbeShare,
  inProbe,
} from "../../shared/outbound/probe-share.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { renameWithRetry } from "../../shared/rename-with-retry.ts";
import { isoFromMs } from "../../shared/time.ts";
import { releaseHolder, takeHolder } from "../../shared/wake.ts";
import {
  jiraChange,
  type JiraChangeQuery,
} from "../../skills/do-item/scripts/lib/tracker/jira/change-probe.ts";
import {
  jiraQuotaAllowance,
  observedJiraQuota,
} from "../../skills/do-item/scripts/lib/tracker/jira/quota.ts";
import type { JiraProbeScope } from "./jira-probe-scopes.ts";
import {
  jiraProbeScopes,
  type JiraProbeScopesResult,
} from "./jira-probe-scopes.ts";
import type { MachineConfig } from "./machine-config.ts";
import { stateRoot } from "../receipts.ts";
import { jiraProbeMs, JIRA_DEFAULT_PROBE_MS } from "./probe-config.ts";
import { floorSeconds, type ProbeSpend } from "./probe-floor.ts";
import { answerText } from "./tracker-probe.ts";

/** Jira's enhanced search is eventually consistent. Leave the freshest updates for the next search. */
const INDEX_LAG_MS = 30_000;
const SEARCH_OVERLAP_MS = INDEX_LAG_MS;
const ESTIMATED_POINTS = 2;

interface ScopeState {
  owner: string;
  checkedAt: number;
  retryAt: number | null;
  cost: number;
  /** Repository paths that contributed this scope, for retaining only unreadable scopes. */
  paths?: string[];
}

interface Kept {
  v: 1;
  startedAt: number;
  nextScope?: number;
  scopes: Record<string, ScopeState>;
}

export function jiraProbeRoot(root = stateRoot()): string {
  return join(root, "probe-jira");
}

function statePath(dir: string): string {
  return join(dir, "state.json");
}

function readState(dir: string): Outcome<Kept | null, "unreadable"> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(statePath(dir), "utf8"));
  } catch (error) {
    return errnoCode(error) === "ENOENT"
      ? ok(null)
      : failed(
          "unreadable",
          `the saved state could not be read: ${answerText(error)}`,
          error,
        );
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== 1 ||
    !Number.isFinite(parsed.startedAt) ||
    !isRecord(parsed.scopes) ||
    !Object.values(parsed.scopes).every(validScope)
  )
    return failed("unreadable", "the kept Jira probe state is invalid");
  return ok(parsed as unknown as Kept);
}

function validScope(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.owner === "string" &&
    Number.isFinite(value.cost) &&
    Number.isFinite(value.checkedAt) &&
    (value.retryAt === null || Number.isFinite(value.retryAt)) &&
    (value.paths === undefined ||
      (Array.isArray(value.paths) &&
        value.paths.every((path) => typeof path === "string")))
  );
}

function writeState(dir: string, state: Kept): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = `${statePath(dir)}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameWithRetry(temporary, statePath(dir));
}

type ReadAllowance = (owner: string) => number | null;

function scopeFloor(
  scopes: readonly { owner: string; cost: number }[],
  share: number,
  allowance: ReadAllowance,
  estimate: boolean,
): { seconds: number; binds: string | null } {
  const spends: ProbeSpend[] = [];
  let unknown = scopes.length === 0;
  for (const { owner, cost } of scopes) {
    const limit = allowance(owner);
    if (limit === null) unknown = true;
    else
      spends.push({
        service: "jira",
        owner,
        unit: "Jira points",
        perRun: estimate ? ESTIMATED_POINTS : Math.max(cost, ESTIMATED_POINTS),
        allowance: limit,
      });
  }
  const floor = floorSeconds(spends, "jira", share);
  const fallback = JIRA_DEFAULT_PROBE_MS / 1000;
  return unknown && floor.seconds < fallback
    ? { seconds: fallback, binds: "a Jira hourly quota has yet to be observed" }
    : floor;
}

/** The install/report target uses the most recent population, with a five-minute floor until it knows the allowance. */
export function jiraProbeFloors(
  machine: MachineConfig,
  dir = jiraProbeRoot(),
): {
  observed: ReturnType<typeof scopeFloor>;
  estimate: ReturnType<typeof scopeFloor>;
  unread: string | null;
} {
  const read = readState(dir);
  const scopes = Object.values(read.ok ? (read.value?.scopes ?? {}) : {});
  const share = machine.probeShare ?? DEFAULT_PROBE_SHARE;
  return {
    observed: scopeFloor(scopes, share, jiraQuotaAllowance, false),
    estimate: scopeFloor(scopes, share, jiraQuotaAllowance, true),
    unread: read.ok ? null : read.failure.reason,
  };
}

interface ScopeReport {
  project: string;
  paths: string[];
  status: "changed" | "unchanged" | "refused" | "unreadable";
  calls: number;
  estimatedPoints: number;
  hourlyAllowance: number | null;
  remaining?: number | null;
  quotaResetsAt?: string | null;
  since?: string;
  reason?: string;
  until?: string;
  wakes?: Record<string, string>;
}

export interface JiraProbeReport {
  service: "jira";
  status: "off" | "busy" | "waiting" | "probed" | "unreadable";
  scopes: ScopeReport[];
  floorSeconds?: number;
  next?: string;
  reason?: string;
  unkept?: string;
  /** Saved repository scopes that did not read, so their repositories are not probed. */
  dropped?: string[];
  /** Why a saved repository queue did not read, by repository path. */
  droppedReasons?: Record<string, string>;
}

export interface JiraProbeDeps {
  clock?: Pick<Clock, "now">;
  dir?: string;
  scopes(
    machine: MachineConfig,
  ): Promise<Outcome<JiraProbeScopesResult, "unreadable">>;
  search(scope: JiraProbeScope, query: JiraChangeQuery): Promise<boolean>;
  wake(path: string, reason: string): Promise<Outcome<string, "failed">>;
  allowance: ReadAllowance;
  quota?(owner: string): BudgetWindow | null;
}

export const liveJiraProbe = {
  scopes: jiraProbeScopes,
  search: ({ transport, project }: JiraProbeScope, query: JiraChangeQuery) =>
    jiraChange(transport, project, query),
  allowance: jiraQuotaAllowance,
  quota: observedJiraQuota,
};

function scopeFailure(
  report: ScopeReport,
  old: ScopeState,
  error: unknown,
): { report: ScopeReport; state: ScopeState } {
  const failure = failureOf(error);
  const retryAt =
    failure.code === "rate-limited" ? (failure.until ?? null) : null;
  report.status = failure.code === "rate-limited" ? "refused" : "unreadable";
  report.reason = answerText(error);
  if (retryAt !== null) report.until = isoFromMs(retryAt);
  return { report, state: { ...old, retryAt } };
}

function reportQuota(
  report: ScopeReport,
  owner: string,
  deps: JiraProbeDeps,
): void {
  report.hourlyAllowance = deps.allowance(owner);
  const quota = deps.quota?.(owner);
  if (quota == null) return;
  report.remaining = quota.remaining;
  report.quotaResetsAt =
    quota.resetAt === null ? null : isoFromMs(quota.resetAt);
}

async function probeScope(
  scope: JiraProbeScope,
  old: ScopeState,
  now: number,
  deps: JiraProbeDeps,
): Promise<{ report: ScopeReport; state: ScopeState }> {
  const { project, paths, identities, keys } = scope;
  const report: ScopeReport = {
    project,
    paths,
    status: "unchanged",
    calls: 0,
    estimatedPoints: 0,
    hourlyAllowance: deps.allowance(scope.owner),
  };
  if (old.retryAt !== null && old.retryAt > now)
    return {
      report: { ...report, status: "refused", until: isoFromMs(old.retryAt) },
      state: old,
    };
  const through = now - INDEX_LAG_MS;
  const since = old.checkedAt;
  report.since = isoFromMs(since);
  let changed: boolean;
  try {
    changed = await inProbe(() =>
      deps.search(scope, { identities, keys, since, before: through }),
    );
  } catch (error) {
    return scopeFailure(report, { ...old, owner: scope.owner }, error);
  }
  report.calls = 1;
  report.estimatedPoints = changed ? 2 : 1;
  reportQuota(report, scope.owner, deps);
  report.status = changed ? "changed" : "unchanged";
  return {
    report,
    state: {
      owner: scope.owner,
      // Re-read the final index-lag window: Jira can publish an issue after
      // its update timestamp has already fallen behind the previous bound.
      checkedAt: through - SEARCH_OVERLAP_MS,
      retryAt: null,
      cost: report.estimatedPoints,
      paths: scope.paths,
    },
  };
}

async function wakeScope(
  report: ScopeReport,
  wake: JiraProbeDeps["wake"],
): Promise<boolean> {
  const results = await Promise.all(
    report.paths.map(async (path) => {
      try {
        const result = await wake(
          path,
          `probe: Jira ${report.project} issues updated`,
        );
        return {
          path,
          ok: result.ok,
          detail: result.ok ? result.value : result.failure.reason,
        };
      } catch (error) {
        return { path, ok: false, detail: answerText(error) };
      }
    }),
  );
  report.wakes = Object.fromEntries(
    results.map(({ path, detail }) => [path, detail]),
  );
  return results.every((result) => result.ok);
}

interface PreparedScope {
  scope: JiraProbeScope;
  previous: ScopeState;
  savedPaths: string[];
}

function prepareScopes(
  scopes: JiraProbeScope[],
  kept: Kept | null,
  now: number,
): PreparedScope[] {
  return scopes.map((scope) => {
    const saved = kept?.scopes[scope.id];
    return {
      scope,
      savedPaths: saved?.paths ?? [],
      previous: {
        checkedAt: now - INDEX_LAG_MS - JIRA_DEFAULT_PROBE_MS,
        retryAt: null,
        cost: ESTIMATED_POINTS,
        ...saved,
        owner: scope.owner,
        paths: scope.paths,
      },
    };
  });
}

function floorWait(
  scopes: PreparedScope[],
  kept: Kept,
  now: number,
  share: number,
  allowance: ReadAllowance,
): Pick<JiraProbeReport, "floorSeconds" | "next"> | null {
  const floor = scopeFloor(
    scopes.map(({ previous }) => previous),
    share,
    allowance,
    false,
  );
  const floorMs = Math.ceil(floor.seconds / 60) * 60_000;
  const next = kept.startedAt + floorMs;
  return now < next
    ? { floorSeconds: Math.ceil(floor.seconds), next: isoFromMs(next) }
    : null;
}

function keepState(dir: string, next: Kept, woke: boolean): string | undefined {
  try {
    writeState(dir, next);
  } catch (error) {
    return `the Jira probe state was not written: ${answerText(error)}`;
  }
  return woke ? undefined : "a wake did not record";
}

/** Settle each request before the next admission, while wakes run concurrently. */
async function readScopes(
  scopes: PreparedScope[],
  next: Kept,
  now: number,
  apply: boolean,
  deps: JiraProbeDeps,
  dropped: readonly string[],
): Promise<{ reports: ScopeReport[]; woke: boolean }> {
  const reports: ScopeReport[] = [];
  const wakes: Promise<boolean>[] = [];
  const start = next.nextScope ?? 0;
  const ordered = scopes.map(
    (_, index) => scopes[(start + index) % scopes.length] as PreparedScope,
  );
  for (const { scope, previous, savedPaths } of ordered) {
    const result = await probeScope(scope, previous, now, deps);
    // A repository can be temporarily unreadable while another repository
    // shares its scope. Keep its older cursor and paths until it returns, so
    // advancing the readable repository cannot skip its recovery window. A
    // repository removed from the configuration is not unreadable and drops.
    const droppedPaths = savedPaths.filter(
      (path) => dropped.includes(path) && !scope.paths.includes(path),
    );
    if (droppedPaths.length > 0) {
      result.state.checkedAt = Math.min(
        result.state.checkedAt,
        previous.checkedAt,
      );
      result.state.paths = [...scope.paths, ...droppedPaths];
    }
    next.scopes[scope.id] = result.state;
    reports.push(result.report);
    if (result.report.since !== undefined) next.startedAt = now;
    if (apply && result.report.status === "changed")
      wakes.push(
        wakeScope(result.report, deps.wake).then((woke) => {
          if (!woke) result.state.checkedAt = previous.checkedAt;
          return woke;
        }),
      );
  }
  next.nextScope = scopes.length === 0 ? 0 : (start + 1) % scopes.length;
  return { reports, woke: (await Promise.all(wakes)).every(Boolean) };
}

function initialReport(dir: string, report: JiraProbeReport): Kept | null {
  const read = readState(dir);
  if (read.ok) return read.value;
  report.reason = read.failure.reason;
  return null;
}

/** Keep only cursors tied to repositories whose current scope was unreadable. */
function keptDroppedScopes(kept: Kept | null, dropped: readonly string[]) {
  return Object.fromEntries(
    Object.entries(kept?.scopes ?? {}).filter(([, scope]) =>
      scope.paths?.some((path) => dropped.includes(path)),
    ),
  );
}

function withDropped(
  dropped: readonly string[],
  droppedReasons?: Readonly<Record<string, string>>,
): Pick<JiraProbeReport, "dropped" | "droppedReasons"> | Record<never, never> {
  return {
    ...(dropped.length === 0 ? {} : { dropped: [...dropped] }),
    ...(droppedReasons === undefined || Object.keys(droppedReasons).length === 0
      ? {}
      : { droppedReasons: { ...droppedReasons } }),
  };
}

async function finishScopes(
  report: JiraProbeReport,
  scopes: PreparedScope[],
  kept: Kept | null,
  dropped: readonly string[],
  droppedReasons: Readonly<Record<string, string>> | undefined,
  now: number,
  apply: boolean,
  dir: string,
  deps: JiraProbeDeps,
): Promise<JiraProbeReport> {
  const next: Kept = {
    v: 1,
    startedAt: kept?.startedAt ?? now,
    nextScope: kept?.nextScope ?? 0,
    scopes: keptDroppedScopes(kept, dropped),
  };
  const { reports, woke } = await readScopes(
    scopes,
    next,
    now,
    apply,
    deps,
    dropped,
  );
  const unkept = apply ? keepState(dir, next, woke) : undefined;
  return {
    ...report,
    status: "probed",
    scopes: reports,
    ...withDropped(dropped, droppedReasons),
    ...(unkept === undefined ? {} : { unkept }),
  };
}

async function runJiraProbe(
  machine: MachineConfig,
  apply: boolean,
  dir: string,
  report: JiraProbeReport,
  deps: JiraProbeDeps,
): Promise<JiraProbeReport> {
  const now = (deps.clock ?? systemClock).now();
  const kept = initialReport(dir, report);
  const loaded = await deps.scopes(machine);
  if (!loaded.ok)
    return { ...report, status: "unreadable", reason: loaded.failure.reason };
  const { scopes: discovered, dropped, droppedReasons } = loaded.value;
  if (discovered.length === 0)
    return {
      ...report,
      status: "probed",
      ...withDropped(dropped, droppedReasons),
    };
  const scopes = prepareScopes(discovered, kept, now);
  if (apply && kept !== null) {
    const waiting = floorWait(
      scopes,
      kept,
      now,
      effectiveProbeShare("jira", machine.probeShare),
      deps.allowance,
    );
    if (waiting !== null)
      return {
        ...report,
        status: "waiting",
        ...waiting,
        ...withDropped(dropped, droppedReasons),
      };
  }
  return finishScopes(
    report,
    scopes,
    kept,
    dropped,
    droppedReasons,
    now,
    apply,
    dir,
    deps,
  );
}

/** Run the Jira job in isolation. Only an applying probe keeps its cursor or wakes ticks. */
export async function probeJira(
  machine: MachineConfig,
  apply: boolean,
  deps: JiraProbeDeps,
): Promise<JiraProbeReport> {
  const report: JiraProbeReport = {
    service: "jira",
    status: "off",
    scopes: [],
  };
  if (jiraProbeMs(machine) === null) return report;
  const dir = deps.dir ?? jiraProbeRoot();
  const lock = join(dir, "lock");
  if (apply && !takeHolder(lock)) return { ...report, status: "busy" };
  try {
    return await runJiraProbe(machine, apply, dir, report, deps);
  } catch (error) {
    return { ...report, status: "unreadable", reason: answerText(error) };
  } finally {
    if (apply) releaseHolder(lock);
  }
}
