// Scope: deduplicate operator-declared shared accounts and disclose only
// wait times for work in the viewer's repositories.
import {
  fleetScopeOn,
  type HeldAccess,
  wholeFleetAccess,
} from "../../core/viewer/access.ts";
import type {
  AccountBudget,
  ViewerHealthSummary,
} from "@jig/protocol/contract";
import { grantedHosts } from "../../program/issue-offers.ts";
import { isUnreadableRecord } from "../../storage/past-damage.ts";
import type { BoundRepository } from "./work-rows.ts";
import type { RecoveredHubStorage } from "../../storage/index.ts";

const WAIT_FRESH_MS = 120_000;
type Storage = Pick<
  RecoveredHubStorage,
  | "accountReports"
  | "workItem"
  | "pendingOfferHosts"
  | "enrollments"
  | "evaluatedCapacityWaits"
>;
type Reports = ReturnType<Storage["accountReports"]>;

function activeAccount(account: AccountBudget, nowMs: number): AccountBudget {
  if (account.noReading === "access-expired") return account;
  let hasActive = false;
  const windows = account.windows.flatMap((window) => {
    if (window.resetsAtMs !== null && window.resetsAtMs <= nowMs)
      return window.reservePercent === null
        ? []
        : [{ ...window, usedPercent: null, resetsAtMs: null }];
    if (window.usedPercent !== null) hasActive = true;
    return [window];
  });
  return {
    ...account,
    readAtMs: hasActive ? account.readAtMs : null,
    windows,
    // The windows it read have reset since, so there is nothing new to show yet.
    ...(account.readAtMs !== null && !hasActive && !account.noReading
      ? { noReading: "not-read-yet" }
      : {}),
  };
}

function mergedWindows(
  newest: AccountBudget,
  other: AccountBudget | undefined,
) {
  const applies = new Set(
    (other?.windows ?? []).flatMap((window) =>
      window.group && window.applies ? [window.group] : [],
    ),
  );
  return newest.windows.map((window) =>
    window.group && applies.has(window.group)
      ? { ...window, applies: true }
      : window,
  );
}

function mergeAccount(
  account: AccountBudget,
  prior: AccountBudget | undefined,
  nowMs: number,
): AccountBudget {
  const fresh = activeAccount(account, nowMs);
  const newest =
    !prior || (fresh.readAtMs ?? 0) > (prior.readAtMs ?? 0) ? fresh : prior;
  const limitUntilMs = Math.max(
    fresh.limitUntilMs ?? 0,
    prior?.limitUntilMs ?? 0,
  );
  return {
    ...newest,
    windows: mergedWindows(newest, newest === fresh ? prior : fresh),
    ...(fresh.models || prior?.models
      ? {
          models: [
            ...new Set([...(prior?.models ?? []), ...(fresh.models ?? [])]),
          ]
            .sort((a, b) => a.localeCompare(b))
            .slice(0, 24),
        }
      : {}),
    limitUntilMs: limitUntilMs > nowMs ? limitUntilMs : null,
  };
}

function budgets(
  reports: Reports,
  visibleHostIds: readonly string[],
  nowMs: number,
) {
  const selected = new Map<string, AccountBudget>();
  // If two reports carry the same reading, the latest report describes its sign-in.
  for (const { hostId, accounts } of reports.toSorted(
    (a, b) => b.reportedAtMs - a.reportedAtMs,
  )) {
    if (!visibleHostIds.includes(hostId)) continue;
    for (const [index, account] of accounts.entries()) {
      const key = account.shared
        ? JSON.stringify([account.provider, account.name])
        : JSON.stringify([hostId, index]);
      selected.set(key, mergeAccount(account, selected.get(key), nowMs));
    }
  }
  return [...selected.values()].slice(0, 1000);
}

function waitsByWork(reports: Reports, nowMs: number) {
  const blocked = new Map<string, Map<string, number>>();
  for (const { hostId, waits, reportedAtMs } of reports) {
    if (nowMs - reportedAtMs > WAIT_FRESH_MS) continue;
    for (const { workId, untilMs } of waits) {
      if (untilMs <= nowMs) continue;
      const hosts = blocked.get(workId) ?? new Map<string, number>();
      hosts.set(hostId, untilMs);
      blocked.set(workId, hosts);
    }
  }
  return blocked;
}

function blockedAccounts(
  reports: Reports,
  hostTimes: ReadonlyMap<
    string,
    { readonly until: number; readonly exact: boolean }
  >,
  nowMs: number,
  into: Set<string>,
) {
  for (const { hostId, accounts } of reports) {
    const entry = hostTimes.get(hostId);
    if (entry === undefined) continue;
    for (const { name, limitUntilMs } of accounts)
      if (
        limitUntilMs !== null &&
        limitUntilMs > nowMs &&
        (entry.exact
          ? limitUntilMs === entry.until
          : limitUntilMs >= entry.until)
      )
        into.add(name);
  }
}

/** Stands among the degraded sources while a damaged record keeps the Hub from
 * telling whether work of these repositories waits for an account. No count is
 * told then, because it could be too low. */
const UNREADABLE_WORK = "work:unreadable-record";

/** The work, if it is in these repositories. Only such work can be damaged. */
function readWork(
  storage: Storage,
  workId: string,
  repositoryIds: readonly string[],
) {
  try {
    return storage.workItem(workId, repositoryIds);
  } catch (error) {
    if (!isUnreadableRecord(error)) throw error;
    return UNREADABLE_WORK;
  }
}

function workWait(
  workId: string,
  context: {
    readonly storage: Storage;
    readonly repositories: readonly BoundRepository[];
    readonly repositoryIds: readonly string[];
    readonly eligible: ReturnType<typeof grantedHosts>;
    readonly waits: ReturnType<typeof waitsByWork>;
    readonly blocked: ReadonlyMap<string, number>;
    readonly unoffered: ReadonlySet<string>;
    readonly nowMs: number;
  },
) {
  const {
    storage,
    repositories,
    repositoryIds,
    eligible,
    waits,
    blocked,
    unoffered,
    nowMs,
  } = context;
  const work = readWork(storage, workId, repositoryIds);
  if (work === UNREADABLE_WORK) return work;
  if (!work?.open || work.controls.length || work.attempt?.terminal === null)
    return undefined;
  const offers = storage.pendingOfferHosts(workId, nowMs);
  if (offers.length === 0 && !unoffered.has(workId)) return undefined;
  const repo = repositories.find(
    ({ repositoryId }) => repositoryId === work.item.repositoryId,
  )?.repoId;
  const hosts = new Set([
    ...offers,
    ...eligible
      .filter(
        ({ scope }) => repo !== undefined && scope.repositories.includes(repo),
      )
      .map(({ hostId }) => hostId),
  ]);
  if (!hosts.size) return undefined;
  const hostTimes = new Map<
    string,
    { readonly until: number; readonly exact: boolean }
  >();
  for (const host of hosts) {
    const perWork = waits.get(workId)?.get(host);
    const until = perWork ?? blocked.get(host);
    if (until === undefined) return undefined;
    hostTimes.set(host, { until, exact: perWork !== undefined });
  }
  return {
    until: Math.min(...[...hostTimes.values()].map(({ until }) => until)),
    repo,
    hostTimes,
  };
}

function visibleWait(
  storage: Storage,
  repositories: readonly BoundRepository[],
  reports: Reports,
  canSeeAccounts: (repoId: string) => boolean,
  nowMs: number,
) {
  const repositoryIds = repositories.map(({ repositoryId }) => repositoryId);
  const waits = waitsByWork(reports, nowMs);
  const blocked = new Map(
    reports.flatMap(({ hostId, reportedAtMs, blockedUntilMs }) =>
      blockedUntilMs !== undefined &&
      blockedUntilMs > nowMs &&
      nowMs - reportedAtMs <= WAIT_FRESH_MS
        ? [[hostId, blockedUntilMs] as const]
        : [],
    ),
  );
  const eligible = grantedHosts(storage.enrollments(), nowMs);
  const unoffered = new Set(
    blocked.size || waits.size ? storage.evaluatedCapacityWaits() : [],
  );
  const context = {
    storage,
    repositories,
    repositoryIds,
    eligible,
    waits,
    blocked,
    unoffered,
    nowMs,
  };
  let earliest: number | undefined;
  let items = 0;
  const waitingRepos = new Set<string>();
  const blockingAccounts = new Set<string>();

  for (const workId of new Set([...waits.keys(), ...unoffered])) {
    const found = workWait(workId, context);
    if (!found) continue;
    if (found === UNREADABLE_WORK) return found;
    earliest = Math.min(earliest ?? found.until, found.until);
    items += 1;
    if (found.repo) waitingRepos.add(found.repo);
    if (found.repo && canSeeAccounts(found.repo))
      blockedAccounts(reports, found.hostTimes, nowMs, blockingAccounts);
  }
  if (earliest === undefined) return undefined;
  const sorted = (values: ReadonlySet<string>) =>
    [...values].sort((a, b) => a.localeCompare(b)).slice(0, 8);
  return {
    untilMs: earliest,
    wait: {
      items,
      repositories: sorted(waitingRepos),
      ...(blockingAccounts.size ? { accounts: sorted(blockingAccounts) } : {}),
    },
  };
}

export function accountHealth(
  storage: Storage,
  access: HeldAccess,
  repositories: readonly BoundRepository[],
  showHealth: boolean,
  nowMs: number,
): Pick<
  ViewerHealthSummary,
  "accounts" | "capacityWaitUntilMs" | "capacityWait"
> & { readonly degradedSources?: string[] } {
  const reports = storage.accountReports(nowMs);
  // A narrower scope may show a shared host, never whose accounts it uses.
  const fleet = showHealth ? wholeFleetAccess(access) : undefined;
  const wait = visibleWait(
    storage,
    repositories,
    reports,
    (repoId) => !!fleet && fleetScopeOn(fleet, repoId) === "all",
    nowMs,
  );
  return {
    ...(fleet
      ? { accounts: budgets(reports, fleet.visibleHostIds, nowMs) }
      : {}),
    ...(wait === UNREADABLE_WORK ? { degradedSources: [UNREADABLE_WORK] } : {}),
    ...(wait && wait !== UNREADABLE_WORK
      ? { capacityWaitUntilMs: wait.untilMs, capacityWait: wait.wait }
      : {}),
  };
}
