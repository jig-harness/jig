// Scope: deduplicate operator-declared shared accounts and disclose only
// wait times for work in the viewer's repositories.
import type {
  AccountBudget,
  ViewerHealthSummary,
} from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import { grantedHosts } from "../../program/issue-offers.ts";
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

function visibleWait(
  storage: Storage,
  repositories: readonly BoundRepository[],
  reports: Reports,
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
    blocked.size ? storage.evaluatedCapacityWaits() : [],
  );
  let earliest: number | undefined;

  for (const workId of new Set([...waits.keys(), ...unoffered])) {
    const work = storage.workItem(workId, repositoryIds);
    if (!work?.open || work.controls.length || work.attempt?.terminal === null)
      continue;
    const offers = storage.pendingOfferHosts(workId, nowMs);
    if (offers.length === 0 && !unoffered.has(workId)) continue;
    const repo = repositories.find(
      ({ repositoryId }) => repositoryId === work.item.repositoryId,
    )?.repoId;
    const hosts = new Set([
      ...offers,
      ...eligible
        .filter(
          ({ scope }) =>
            repo !== undefined && scope.repositories.includes(repo),
        )
        .map(({ hostId }) => hostId),
    ]);
    if (!hosts.size) continue;
    const times = [...hosts].map(
      (host) => waits.get(workId)?.get(host) ?? blocked.get(host),
    );
    if (times.some((until) => until === undefined)) continue;
    const until = Math.min(...times.filter((value) => value !== undefined));
    earliest = Math.min(earliest ?? until, until);
  }
  return earliest;
}

export function accountHealth(
  storage: Storage,
  access: Pick<ViewerAccess, "capabilities" | "fleetScope" | "visibleHostIds">,
  repositories: readonly BoundRepository[],
  showHealth: boolean,
  nowMs: number,
): Pick<ViewerHealthSummary, "accounts" | "capacityWaitUntilMs"> {
  const reports = storage.accountReports(nowMs);
  const capacityWaitUntilMs = visibleWait(
    storage,
    repositories,
    reports,
    nowMs,
  );
  // A narrower scope may show a shared host, never whose accounts it uses.
  const canSeeAccounts =
    showHealth &&
    access.fleetScope === "all" &&
    (access.capabilities.includes("health.read") ||
      access.capabilities.includes("fleet.read"));
  return {
    ...(canSeeAccounts
      ? { accounts: budgets(reports, access.visibleHostIds, nowMs) }
      : {}),
    ...(capacityWaitUntilMs === undefined ? {} : { capacityWaitUntilMs }),
  };
}
