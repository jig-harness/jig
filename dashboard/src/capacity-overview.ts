/**
 * What the Capacity view's overview strip says about the fleet: the slots it
 * holds, what the workers were briefed to do, how much of the work a
 * frontier model read, and where queued work waits on no account at all.
 *
 * Every figure is derived from the line and the capacity read alone. Unknown
 * is never zero, and zero is never unknown.
 */
import {
  type ServedStage,
  serves,
  SERVED_STAGES,
} from "../../plugin/dispatch/lib/account-stages.ts";
import type {
  LineAccount,
  LineQueued,
  LineSnapshot,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { anatomyTotal } from "../../plugin/shared/agent-harness/token-anatomy.ts";
import {
  FRONTIER_TIERS,
  type StageAnatomy,
  type WorkerSummary,
} from "../../plugin/shared/capacity/snapshot.ts";
import { plural } from "./format.ts";
import { wallIsUp } from "./view.ts";

/** A stage a queued target waits for. */
export type QueuedStage = "pickup" | "rearm" | "followup";

/** How a percent reads: one decimal at most, never past 100. */
const PERCENT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

function boundedPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/** The slots the fleet holds, and the caps they count against; `worker` is `null` while a lease was not read. */
export interface FleetSlots {
  dispatch: number;
  worker: number | null;
  cap: number;
}

/** Every account's slots together: a worker whose lease any account did not read leaves the fleet's unknown. */
export function fleetSlots(accounts: readonly LineAccount[]): FleetSlots {
  let dispatch = 0;
  let worker: number | null = 0;
  let cap = 0;
  for (const account of accounts) {
    dispatch += account.dispatchHeld ?? account.held;
    worker =
      worker === null || account.workerHeld === undefined
        ? null
        : worker + account.workerHeld;
    cap += account.cap;
  }
  return { dispatch, worker, cap };
}

/** How much of every stage's work a frontier model read. */
export interface FrontierShare {
  /** Frontier tokens as a share of every stage's tokens, in percent; `null` when no token was read. */
  percent: number | null;
  /** Every token the stages read; `null` when no token was read. */
  tokens: number | null;
  /** Whether unread launch usage may put the share above `percent`. */
  floor: boolean;
}

/**
 * The frontier share over `stages`, whose launches `unread` counts what was
 * left out of: a reading the collector could not complete makes the share a
 * floor rather than the whole of it.
 */
export function frontierShare(
  stages: readonly StageAnatomy[],
  unread: { launchRecords: number; sessionFiles: number },
): FrontierShare {
  let total = 0;
  let frontier = 0;
  for (const stage of stages) {
    total += anatomyTotal(stage.tokens);
    for (const model of stage.models)
      if (model.tier !== null && FRONTIER_TIERS.includes(model.tier))
        frontier += anatomyTotal(model.tokens);
  }
  const floor =
    unread.launchRecords > 0 ||
    unread.sessionFiles > 0 ||
    stages.some((stage) => stage.launchesWithoutUsage > 0);
  return total === 0
    ? { percent: null, tokens: null, floor }
    : {
        percent: boundedPercent((100 * frontier) / total),
        tokens: total,
        floor,
      };
}

/** What one stage's bar shows: the frontier part of its tokens beside every other model's. */
export interface StageShare {
  /** The frontier share of the stage's tokens, in percent. */
  frontierPct: number;
  /** The other models' share, in percent. */
  otherPct: number;
  tokens: number;
  /** Whether unread launch usage may put the frontier share above `frontierPct`. */
  floor: boolean;
  /** Whether the stage read no token at all. */
  empty: boolean;
}

/** The frontier and other-model shares of `stage`'s own token total. */
export function stageShare(stage: StageAnatomy): StageShare {
  const tokens = anatomyTotal(stage.tokens);
  let frontier = 0;
  for (const model of stage.models)
    if (model.tier !== null && FRONTIER_TIERS.includes(model.tier))
      frontier += anatomyTotal(model.tokens);
  const frontierPct =
    tokens === 0 ? 0 : boundedPercent((100 * frontier) / tokens);
  return {
    frontierPct,
    otherPct: tokens === 0 ? 0 : boundedPercent(100 - frontierPct),
    tokens,
    floor: stage.launchesWithoutUsage > 0,
    empty: tokens === 0,
  };
}

/** What the worker briefs tile says: none, unreadable, a count, or a floor of it. */
export function briefsLabel(workers: WorkerSummary | undefined): string {
  if (workers === undefined) return "None recorded";
  if (workers.telemetry === "unreadable") return "Unreadable";
  const { briefs, usage } = workers.total;
  const floor = workers.recordsLeftOut > 0 || usage.unavailable > 0;
  return `${floor ? "At least " : ""}${plural(briefs, "brief")}`;
}

/** How many accounts are flat-rate, against every account: `2 of 6 accounts flat-rate`. */
export function flatRateCount(accounts: readonly LineAccount[]): string {
  const flat = accounts.filter((a) => a.billing === "flat-rate").length;
  return `${flat} of ${accounts.length} accounts flat-rate`;
}

/**
 * The stage a queued target waits for: a target a session re-arms is
 * `rearm`; a merged pull request, and one whose follow-up a hold stands
 * down, is `followup`; every other target is a `pickup`.
 */
export function queuedStage(entry: LineQueued): QueuedStage {
  if (entry.source === "re-armable") return "rearm";
  if (entry.source === "merged" || entry.group === "followup-held")
    return "followup";
  return "pickup";
}

/** Whether the account's routing weight was recorded; an unrecorded one is unknown, not zero. */
export function weightRecorded(account: LineAccount): boolean {
  return account.weight !== undefined && account.weight.configured !== null;
}

/** Whether `account` can start `stage` now: it serves it and nothing holds it out of admission. */
function canStart(
  account: LineAccount,
  stage: QueuedStage,
  nowMs: number,
): boolean {
  // The line writes the stages as plain names; a stage the account does
  // not name, and so does not serve, can start nothing there.
  if (!serves({ stages: account.stages as ServedStage[] | undefined }, stage))
    return false;
  // A weight no machine file recorded is unknown, not zero: nothing says
  // the account may be picked, so it is not counted as the one that can.
  if (!weightRecorded(account)) return false;
  if (account.weight?.configured === 0) return false;
  return (
    account.notAdmitted === null &&
    !account.wallUnrecorded &&
    !wallIsUp(account, nowMs)
  );
}

/** Queued work one stage and repository waits for with no account that can start it. */
export interface Bottleneck {
  stage: QueuedStage;
  repo: string;
  count: number;
}

/**
 * Every stage and repository whose queued work has no eligible account, by
 * the queued count, the largest first. With no account at all nothing is
 * called out: then no account is the whole line's, not one stage's.
 */
export function bottlenecks(line: LineSnapshot, nowMs: number): Bottleneck[] {
  if (line.accounts.length === 0) return [];
  const waiting = new Map<string, Bottleneck>();
  for (const entry of line.queue) {
    const stage = queuedStage(entry);
    if (line.accounts.some((account) => canStart(account, stage, nowMs)))
      continue;
    const key = `${stage}\u0000${entry.repo}`;
    const known = waiting.get(key);
    if (known === undefined)
      waiting.set(key, { stage, repo: entry.repo, count: 1 });
    else known.count++;
  }
  return [...waiting.values()].sort(
    (a, b) =>
      b.count - a.count ||
      a.stage.localeCompare(b.stage) ||
      a.repo.localeCompare(b.repo),
  );
}

/** The percent a share reads in text. */
export function percentText(percent: number): string {
  return `${PERCENT.format(percent)}%`;
}

/** The stages an account that narrows its stages no longer serves. */
export function excludedStages(account: LineAccount): readonly string[] {
  if (account.stages === undefined) return [];
  return SERVED_STAGES.filter((stage) => !account.stages?.includes(stage));
}
