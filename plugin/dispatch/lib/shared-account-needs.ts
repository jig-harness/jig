/**
 * Urgent, notified needs for shared accounts (`shared-account-quota`):
 *
 * 1. **Reserve crossed**: an account with a declared `reserve` reached
 *    `100% - reserve` on an active usage window — one need per account and
 *    window, clearing automatically once that window resets below the reserve.
 * 2. **Usage limit wall on a shared account**: an explicit usage-limit wall
 *    stands on an account declaring `outside_consumers` — clears when the wall
 *    lifts.
 * 3. **Outside-consumer quota-failure report**: an active report in
 *    `<stateRoot>/outside-quota/` — raises the urgent need and walls the
 *    account even when no dispatcher pass ran on it, clearing at the reported
 *    reset (or after `wall_backoff` when none was given).
 *
 * Notice keys open with `host shared-account-quota `, so delivery at the
 * host's home repository suppresses duplicates across ticks and repositories,
 * and stale suppression records retire once each incident clears.
 */
import { swallow } from "../../shared/errors.ts";
import { isoFromMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import {
  evaluateReserve,
  hasReserve,
  isSharedAccount,
} from "./account-reserve.ts";
import { readSubscriptionUsage } from "./codex-usage.ts";
import type { LineNeed, LineNotified } from "./dashboard-contract.ts";
import type { MachineAccount } from "./machine-config.ts";
import { dropStoredRecords, storedWeightsRecords } from "./notice-records.ts";
import { failingNotice } from "./notices.ts";
import { readOutsideQuotaReports } from "./outside-quota.ts";
import { stateDb } from "./state.ts";
import type { Action } from "./types.ts";
import { accountWall, type Wall } from "./walls.ts";

/** Host notice prefix matching `HOST_NOTICE` in `failure-notices.ts`. */
const HOST_NOTICE = "host";

/** Prefix of every shared-account quota notice key (under `HOST_NOTICE`). */
const SHARED_ACCOUNT_QUOTA_KEY = `${HOST_NOTICE} shared-account-quota `;

interface SharedAccountIncident {
  /** Notice key suffix after `host ` (so full key is `host ${keySuffix}`). */
  keySuffix: string;
  /** Full notice key (`host shared-account-quota ...`). */
  key: string;
  account: string;
  target: string;
  title: string;
  since: string;
  reason: string;
  actionHint: string;
  window: string | null;
  resetAt: string;
}

function consumersText(consumers: readonly string[] | undefined): string {
  return consumers !== undefined && consumers.length > 0
    ? consumers.join(", ")
    : "declared reserve";
}

function reserveIncidents(
  account: MachineAccount,
  nowMs: number,
  wallBackoffMs: number,
): SharedAccountIncident[] {
  if (!hasReserve(account) || account.provider !== undefined) return [];
  const reading = readSubscriptionUsage(account);
  if (reading === null || !reading.ok) return [];
  const evaluated = evaluateReserve(account, reading, nowMs, wallBackoffMs);
  const consumers = consumersText(account.outsideConsumers);
  const actionHint =
    "Shift the outside consumer to another account, add quota, or wait until the window resets; the dispatcher has stopped admitting new launches on this account.";
  return evaluated.breaches.map((breach) => {
    const keySuffix = `shared-account-quota ${account.name} reserve ${breach.window} resets ${breach.resetsAt}`;
    return {
      keySuffix,
      key: `${HOST_NOTICE} ${keySuffix}`,
      account: account.name,
      target: `account ${account.name} (${breach.window})`,
      title: `URGENT: shared account ${account.name} reached its ${breach.window} reserve`,
      since: reading.readAt,
      reason: `URGENT: account ${account.name} (shared with ${consumers}) reached its ${breach.window} reserve of ${breach.reservePercent}% free (${breach.usedPercent}% used, admission threshold ${breach.thresholdPercent}%, resets ${breach.resetsAt}). ${actionHint}`,
      actionHint,
      window: breach.window,
      resetAt: breach.resetsAt,
    };
  });
}

function explicitWallIncident(
  account: MachineAccount,
  nowMs: number,
  root: string,
): SharedAccountIncident | null {
  if (!isSharedAccount(account)) return null;
  let wall: Wall | null;
  try {
    wall = accountWall(account, nowMs, root, false);
  } catch (error) {
    swallow(error, `the wall of ${account.name} could not be read`);
    return null;
  }
  if (wall === null) return null;
  if (wall.refusal !== undefined && wall.refusal !== "rate-limited")
    return null;
  const consumers = consumersText(account.outsideConsumers);
  const actionHint =
    "Shift the outside consumer to another account or add quota before it stalls; the dispatcher has stopped admitting launches on this account until the wall lifts.";
  const keySuffix = `shared-account-quota ${account.name} wall resets ${wall.resetAt}`;
  return {
    keySuffix,
    key: `${HOST_NOTICE} ${keySuffix}`,
    account: account.name,
    target: `account ${account.name} (usage limit)`,
    title: `URGENT: shared account ${account.name} hit a usage limit`,
    since: wall.since ?? isoFromMs(nowMs),
    reason: `URGENT: account ${account.name} (shared with ${consumers}) reported a usage limit (${wall.source}), walled until ${wall.resetAt}. ${actionHint}`,
    actionHint,
    window: null,
    resetAt: wall.resetAt,
  };
}

function outsideConsumerIncidents(
  account: MachineAccount,
  nowMs: number,
  wallBackoffMs: number,
  root: string,
): SharedAccountIncident[] {
  const reports = readOutsideQuotaReports(
    account,
    nowMs,
    wallBackoffMs,
    root,
    false,
  );
  const seen = new Set<string>();
  const out: SharedAccountIncident[] = [];
  const actionHint =
    "Shift the outside consumer to a healthy account or wait for quota reset; the dispatcher has walled this account against new launches.";
  for (const report of reports) {
    const winPart = report.window === null ? "" : ` ${report.window}`;
    const keySuffix = `shared-account-quota ${account.name} outside-consumer ${report.consumer}${winPart} resets ${report.effectiveResetAt}`;
    if (seen.has(keySuffix)) continue;
    seen.add(keySuffix);
    const windowLabel =
      report.window === null ? "quota" : `${report.window} window`;
    const resetLabel = report.resetReported
      ? `resets ${report.effectiveResetAt}`
      : `held for wall_backoff until ${report.effectiveResetAt}`;
    out.push({
      keySuffix,
      key: `${HOST_NOTICE} ${keySuffix}`,
      account: account.name,
      target: `account ${account.name} (${report.window ?? report.consumer})`,
      title: `URGENT: outside consumer ${report.consumer} hit quota on ${account.name}`,
      since: report.reportedAt,
      reason: `URGENT: outside consumer ${report.consumer} reported a quota failure on account ${account.name} (${windowLabel}, ${resetLabel}): ${report.reason}. ${actionHint}`,
      actionHint,
      window: report.window,
      resetAt: report.effectiveResetAt,
    });
  }
  return out;
}

/** Collect every active shared-account quota incident across `accounts`. */
function collectSharedAccountIncidents(
  accounts: readonly MachineAccount[],
  nowMs: number,
  wallBackoffMs: number,
  root = stateRoot(),
): SharedAccountIncident[] {
  const incidents: SharedAccountIncident[] = [];
  for (const account of accounts) {
    incidents.push(...reserveIncidents(account, nowMs, wallBackoffMs));
    const wall = explicitWallIncident(account, nowMs, root);
    if (wall !== null) incidents.push(wall);
    incidents.push(
      ...outsideConsumerIncidents(account, nowMs, wallBackoffMs, root),
    );
  }
  return incidents;
}

/** Build `LineNeed` entries for every active shared-account quota incident. */
export function sharedAccountQuotaNeeds(
  accounts: readonly MachineAccount[],
  nowMs: number,
  wallBackoffMs: number,
  root = stateRoot(),
  notifiedByKey?: ReadonlyMap<string, LineNotified>,
): LineNeed[] {
  return collectSharedAccountIncidents(
    accounts,
    nowMs,
    wallBackoffMs,
    root,
  ).map((incident) => ({
    cause: "shared-account-quota",
    urgent: true,
    act: "Do",
    stage: "steer",
    repo: "host",
    target: incident.target,
    pr: null,
    item: null,
    url: null,
    title: incident.title,
    since: incident.since,
    reason: incident.reason,
    decisions: [],
    notified: notifiedByKey?.get(incident.key) ?? null,
    workspaces: [],
  }));
}

/** Build `notify` actions for `applyNotices` at the host's home repository. */
export function sharedAccountQuotaActions(
  accounts: readonly MachineAccount[],
  nowMs: number,
  wallBackoffMs: number,
  root = stateRoot(),
): Action[] {
  return collectSharedAccountIncidents(
    accounts,
    nowMs,
    wallBackoffMs,
    root,
  ).map((incident) => ({
    stage: "notify",
    target: incident.target,
    record: "runtime",
    reason: incident.reason,
    evidence: {
      hostNeed: true,
      urgent: true,
      account: incident.account,
      window: incident.window,
      resetAt: incident.resetAt,
    },
    cause: "shared-account-quota",
    notice: failingNotice(HOST_NOTICE, incident.keySuffix, [incident.reason]),
  }));
}

/** Standing notice keys for all current shared-account quota incidents. */
export function standingSharedAccountQuotaKeys(
  accounts: readonly MachineAccount[],
  nowMs: number,
  wallBackoffMs: number,
  root = stateRoot(),
): string[] {
  return collectSharedAccountIncidents(
    accounts,
    nowMs,
    wallBackoffMs,
    root,
  ).map((incident) => incident.key);
}

/** Drop suppression rows for shared-account quota incidents that have cleared. */
export function retireStaleSharedAccountQuotaRecords(
  standing: readonly string[],
  root = stateRoot(),
): void {
  const db = stateDb(root);
  dropStoredRecords(
    db,
    storedWeightsRecords(db, SHARED_ACCOUNT_QUOTA_KEY).filter(
      (r) => !standing.includes(r.key),
    ),
  );
}

/** Compute standing shared-account quota keys and retire any cleared records. */
export function retireSharedAccountNotices(
  machine:
    | { accounts: readonly MachineAccount[]; wallBackoffMs: number }
    | null
    | undefined,
  nowMs: number,
  root = stateRoot(),
): void {
  if (machine == null) return;
  retireStaleSharedAccountQuotaRecords(
    standingSharedAccountQuotaKeys(
      machine.accounts,
      nowMs,
      machine.wallBackoffMs,
      root,
    ),
    root,
  );
}
