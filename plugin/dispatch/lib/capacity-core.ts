/**
 * The pure core of `jig dispatch capacity`: the `capacity-snapshot/v1`
 * report (`shared/capacity/snapshot.ts`) from facts already read
 * (`capacity-collect.ts` reads them). Nothing here reads a file or the
 * clock, so a test gives it facts and checks every number.
 *
 * - **Accounts**: each machine-file account's launches and the hours they
 *   ran, its tokens, the share of ticks it was held at its safety ceiling,
 *   walled or weighted 0 by a person (from the receipts' account weights),
 *   its startup fault, its newest quota reading and its standing wall.
 * - **Stages**: each session's tokens go to the stage of the launch that
 *   names it (its own session, or a drive's round passes); where several
 *   name one session, each request goes to the latest one started before it.
 *   A session on a
 *   dispatch account no launch names is `interactive`. An external
 *   reviewer's rows are the `ai-review` stage, by tier.
 * - **Coupling**: each downstream stage's launches per pickup, reviews per
 *   pickup, and how many launches ran at once, sampled every few minutes.
 * - **Hourly concurrency**: the most launches running at once in each hour
 *   of the window, for the dashboard's sparkline alone: it is not part of the
 *   snapshot schema.
 * - **Findings**: a frontier model on a mechanical stage, an account held
 *   at its safety ceiling past the outage share, a stage whose input the
 *   cache hardly serves.
 */
import type {
  QuotaReading,
  SessionTelemetry,
} from "../../shared/agent-harness/port.ts";
import {
  addAnatomy,
  addToModel,
  anatomyInput,
  anatomyTotal,
  cacheHitPercent,
  type TokenAnatomy,
  zeroAnatomy,
} from "../../shared/agent-harness/token-anatomy.ts";
import { modelTier } from "../../shared/capacity/model-tier.ts";
import {
  type AccountTelemetry,
  CAPACITY_SCHEMA,
  type CapacitySnapshot,
  type ConcurrencyPercentiles,
  type Coupling,
  DISPATCH_STAGES,
  type DispatchStage,
  type Finding,
  FRONTIER_SHARE_MIN_PCT,
  FRONTIER_TIERS,
  LOW_CACHE_HIT_PCT,
  LOW_CACHE_MIN_INPUT,
  MECHANICAL_STAGES,
  type ModelShare,
  REVIEW_STAGE,
  REVIEW_TIERS,
  type ReviewSource,
  type ReviewTier,
  SAFETY_CEILING_OUTAGE_PCT,
  SPEND_WINDOW_MINUTES,
  type SpendGap,
  type StageAnatomy,
  type StandingWall,
  type TelemetryGap,
} from "../../shared/capacity/snapshot.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** How often the concurrency is sampled, in minutes. */
const CONCURRENCY_STEP_MIN = 5;
/** The length of an hourly concurrency bucket, in minutes. */
export const CONCURRENCY_HOUR_MINUTES = 60;

export interface CapacityWindow {
  sinceMs: number;
  untilMs: number;
}

/** A launch as the report reads its record. */
export interface LaunchFacts {
  action: Exclude<DispatchStage, "interactive">;
  account: string;
  createdMs: number;
  /** When it ended; `null` while no end is recorded. */
  endedMs: number | null;
  /** Its sessions' ids, lower case. */
  sessions: string[];
  /** The pass wrapper's recorded token total, available for the dashboard when it has no transcript usage. */
  passUsage?: { model: string; tokens: TokenAnatomy; complete: boolean };
}

/** One receipt's account weights. */
export interface TickWeights {
  weights: { account: string; configured: number | null; reason: string }[];
}

/** One session's tokens, and the accounts whose directories hold its files. */
export interface SessionFacts {
  session: string;
  /** Several accounts where their directories share one store. */
  foundUnder: string[];
  telemetry: SessionTelemetry;
}

/** A session with the account it billed: its launch's, else the one account whose directory holds it, else none. */
interface AttributedSession extends SessionFacts {
  account: string | null;
  launch: LaunchFacts | undefined;
}

/** One reviewer row: one model's tokens in one review. */
export interface ReviewRow {
  /** Which export it came from, by position: two exports may carry one name. */
  input: number;
  source: string;
  reviewId: string;
  tier: ReviewTier;
  model: string;
  tokens: TokenAnatomy;
}

export interface CapacityFacts {
  window: CapacityWindow;
  /** When the report is made. */
  nowMs: number;
  accounts: {
    name: string;
    harness: string;
    gap: TelemetryGap | null;
    /** Whether a session file or directory of it did not read. */
    partial?: boolean;
    /** The usage windows its provider reported, where this host keeps them. */
    usage?: QuotaReading | null;
  }[];
  launches: LaunchFacts[];
  ticks: TickWeights[];
  startup: Map<string, AccountTelemetry["startup"]>;
  walls: Map<string, StandingWall>;
  sessions: SessionFacts[];
  reviews: ReviewRow[];
  /** One entry per review database joined, even one with no row in the window. */
  reviewSources: ReviewSource[];
  unread: CapacitySnapshot["unread"];
}

function days(window: CapacityWindow): number {
  return (window.untilMs - window.sinceMs) / DAY_MS;
}

export function inWindow(ms: number, window: CapacityWindow): boolean {
  return ms >= window.sinceMs && ms < window.untilMs;
}

/** A launch's end for the report: its recorded end, else the window's end. */
function endOf(launch: LaunchFacts, window: CapacityWindow): number {
  return Math.min(launch.endedMs ?? window.untilMs, window.untilMs);
}

/** The milliseconds of `launch` inside the window. */
function runMs(launch: LaunchFacts, window: CapacityWindow): number {
  return Math.max(
    0,
    endOf(launch, window) - Math.max(launch.createdMs, window.sinceMs),
  );
}

function percentOf(part: number, whole: number): number | null {
  return whole === 0 ? null : (100 * part) / whole;
}

/** Rounded to `places` decimals, so a report reads the same each run. */
function round(value: number, places = 2): number {
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

function roundOrNull(value: number | null): number | null {
  return value === null ? null : round(value);
}

/** The tick shares of one account: ceiling, wall, manual 0. */
function tickShares(name: string, ticks: readonly TickWeights[]) {
  let seen = 0;
  let ceiling = 0;
  let walled = 0;
  let manualZero = 0;
  for (const tick of ticks) {
    const weight = tick.weights.find((w) => w.account === name);
    if (weight === undefined) continue;
    seen++;
    if (weight.reason.includes("at safety ceiling")) ceiling++;
    if (/walled until|wall not recorded/.test(weight.reason)) walled++;
    if (weight.configured === 0) manualZero++;
  }
  return {
    ticks: seen,
    safetyCeilingPct: roundOrNull(percentOf(ceiling, seen)),
    wallHitPct: roundOrNull(percentOf(walled, seen)),
    manualZeroPct: roundOrNull(percentOf(manualZero, seen)),
  };
}

/** A session's tokens, every model together. */
function sessionTokens(telemetry: SessionTelemetry): TokenAnatomy {
  const sum = zeroAnatomy();
  for (const tokens of Object.values(telemetry.byModel))
    addAnatomy(sum, tokens);
  return sum;
}

function newestQuota(sessions: readonly AttributedSession[], account: string) {
  let newest: SessionTelemetry["quota"] = null;
  for (const s of sessions)
    if (
      s.account === account &&
      s.telemetry.quota !== null &&
      (newest === null || s.telemetry.quota.observedAt > newest.observedAt)
    )
      newest = s.telemetry.quota;
  return newest;
}

/** The launches naming each session, the earliest started first. */
function ownersOf(
  launches: readonly LaunchFacts[],
): Map<string, LaunchFacts[]> {
  const owners = new Map<string, LaunchFacts[]>();
  const ordered = [...launches].sort(
    (a, b) =>
      a.createdMs - b.createdMs ||
      a.action.localeCompare(b.action) ||
      a.account.localeCompare(b.account),
  );
  for (const launch of ordered)
    for (const session of launch.sessions) {
      const named = owners.get(session) ?? [];
      named.push(launch);
      owners.set(session, named);
    }
  return owners;
}

/**
 * A session several launches name, in one part each: a request is the latest
 * launch's that had started by its time, and the earliest's before that. A
 * session whose requests carry no time stays whole, with the earliest.
 */
function partsOf(
  telemetry: SessionTelemetry,
  owners: readonly LaunchFacts[],
): { launch: LaunchFacts | undefined; telemetry: SessionTelemetry }[] {
  if (owners.length < 2 || telemetry.timed.length === 0)
    return [{ launch: owners[0], telemetry }];
  const parts = owners.map((launch) => ({
    launch,
    timed: [] as SessionTelemetry["timed"],
  }));
  for (const request of telemetry.timed) {
    const at = parts.findLastIndex((p) => p.launch.createdMs <= request.atMs);
    parts[Math.max(0, at)]?.timed.push(request);
  }
  const used = parts.filter((p) => p.timed.length > 0);
  return used.map(({ launch, timed }, i) => {
    const byModel = new Map<string, TokenAnatomy>();
    for (const r of timed)
      byModel.set(
        r.model,
        addAnatomy(byModel.get(r.model) ?? zeroAnatomy(), r.tokens),
      );
    return {
      launch,
      telemetry: {
        ...telemetry,
        byModel: Object.fromEntries(byModel),
        timed,
        requests: timed.length,
        quota: i === used.length - 1 ? telemetry.quota : null,
      },
    };
  });
}

/** Each session, or part of one, with its launch and the account it billed. */
function attribute(facts: CapacityFacts): AttributedSession[] {
  const owners = ownersOf(facts.launches);
  return facts.sessions.flatMap((s) => {
    const only = s.foundUnder.length === 1 ? (s.foundUnder[0] as string) : null;
    return partsOf(s.telemetry, owners.get(s.session) ?? []).map((part) => ({
      ...s,
      ...part,
      account: part.launch?.account ?? only,
    }));
  });
}

/** A session's tokens in `[fromMs, toMs]`. */
function tokensBetween(
  telemetry: SessionTelemetry,
  fromMs: number,
  toMs: number,
): number {
  let tokens = 0;
  for (const request of telemetry.timed)
    if (request.atMs >= fromMs && request.atMs <= toMs)
      tokens += anatomyTotal(request.tokens);
  return tokens;
}

interface Spend {
  tokens: number;
  /** False when some of the account's spend may not be in `tokens`. */
  complete: boolean;
}

/**
 * What `account`'s sessions spent in `[fromMs, toMs]`. A session in a store
 * it shares that no launch names may be its own, so such spend leaves the
 * count incomplete.
 */
function spentBetween(
  sessions: readonly AttributedSession[],
  account: string,
  fromMs: number,
  toMs: number,
): Spend {
  const spend: Spend = { tokens: 0, complete: true };
  for (const s of sessions) {
    if (s.account === account)
      spend.tokens += tokensBetween(s.telemetry, fromMs, toMs);
    else if (
      s.account === null &&
      s.foundUnder.includes(account) &&
      tokensBetween(s.telemetry, fromMs, toMs) > 0
    )
      spend.complete = false;
  }
  return spend;
}

/**
 * What the reading's used share of its weekly window stands for: the
 * tokens the account spent from the window's opening (its reset less its
 * length) to the reading; or why that is unknown. A window that has closed
 * since, or that opened before the report's window, cannot be measured.
 */
export function windowSpend(
  reading: QuotaReading | null,
  facts: Pick<CapacityFacts, "window" | "nowMs">,
  spent: (fromMs: number, toMs: number) => Spend,
): Pick<AccountTelemetry["quota"], "spentInWindow" | "spendGap"> {
  const unknown = (spendGap: SpendGap) => ({ spentInWindow: null, spendGap });
  if (reading === null) return unknown("no-reading");
  const weekly = reading.windows.find(
    (w) => w.windowMinutes === SPEND_WINDOW_MINUTES && w.resetsAt !== null,
  );
  if (weekly === undefined) return unknown("no-window");
  const resetMs = parseMs(weekly.resetsAt as string);
  const openedMs = resetMs - SPEND_WINDOW_MINUTES * 60_000;
  const observedMs = parseMs(reading.observedAt);
  if (resetMs <= facts.nowMs || observedMs < openedMs) return unknown("stale");
  if (openedMs < facts.window.sinceMs) return unknown("before-data");
  return {
    spentInWindow: {
      window: weekly.name,
      openedAt: isoFromMs(openedMs),
      ...spent(openedMs, observedMs),
    },
    spendGap: null,
  };
}

function accountsOf(
  facts: CapacityFacts,
  sessions: readonly AttributedSession[],
): AccountTelemetry[] {
  const span = days(facts.window);
  return facts.accounts.map((account) => {
    const launches = facts.launches.filter((l) => l.account === account.name);
    const hours =
      launches.reduce((ms, l) => ms + runMs(l, facts.window), 0) / HOUR_MS;
    const tokens = zeroAnatomy();
    for (const s of sessions)
      if (s.account === account.name)
        addAnatomy(tokens, sessionTokens(s.telemetry));
    const reading = account.usage ?? newestQuota(sessions, account.name);
    const sessionsRead = account.gap === null || account.gap === "truncated";
    const measured: Pick<
      AccountTelemetry["quota"],
      "spentInWindow" | "spendGap"
    > =
      reading !== null && !sessionsRead
        ? { spentInWindow: null, spendGap: "no-sessions" }
        : windowSpend(reading, facts, (from, to) => {
            const spend = spentBetween(sessions, account.name, from, to);
            const readWhole = account.gap === null && account.partial !== true;
            return { ...spend, complete: spend.complete && readWhole };
          });
    return {
      name: account.name,
      harness: account.harness,
      launches: launches.filter((l) => inWindow(l.createdMs, facts.window))
        .length,
      agentHoursPerDay: round(span > 0 ? hours / span : 0),
      tokens,
      ...tickShares(account.name, facts.ticks),
      startup: facts.startup.get(account.name) ?? null,
      quota: {
        reading,
        wall: facts.walls.get(account.name) ?? null,
        ...measured,
      },
      telemetryGap: account.gap,
    };
  });
}

/** A stage's tokens by model, before shares. */
class StageSum {
  readonly byModel = new Map<string, TokenAnatomy>();
  private readonly ids = new Set<string>();
  /** The sessions added, each counted once however many parts of it were. */
  get sessions(): number {
    return this.ids.size;
  }
  add(id: string, byModel: Record<string, TokenAnatomy>): void {
    this.ids.add(id);
    for (const [model, tokens] of Object.entries(byModel)) {
      const entry = this.byModel.get(model) ?? zeroAnatomy();
      this.byModel.set(model, addAnatomy(entry, tokens));
    }
  }
}

function stageOf(
  key: { stage: StageAnatomy["stage"]; tier?: ReviewTier },
  sum: StageSum,
  launches: number | null,
  withoutUsage: number,
): StageAnatomy {
  const tokens = zeroAnatomy();
  for (const t of sum.byModel.values()) addAnatomy(tokens, t);
  const total = anatomyTotal(tokens);
  const models: ModelShare[] = [...sum.byModel]
    .map(([model, t]) => ({
      model,
      tier: modelTier(model),
      tokens: t,
      sharePct: round(percentOf(anatomyTotal(t), total) ?? 0),
    }))
    .sort((a, b) => b.sharePct - a.sharePct || a.model.localeCompare(b.model));
  return {
    ...key,
    launches,
    sessions: sum.sessions,
    launchesWithoutUsage: withoutUsage,
    tokens,
    cacheHitPct: roundOrNull(cacheHitPercent(tokens)),
    models,
  };
}

function addRecordedUsage(
  sum: StageSum,
  launches: readonly LaunchFacts[],
  read: ReadonlySet<LaunchFacts>,
  readSessions: ReadonlySet<string>,
): number {
  let incomplete = 0;
  for (const launch of launches) {
    if (read.has(launch)) continue;
    const usage = launch.passUsage;
    // Resumed launches can share a transcript. Its attributed usage and a
    // pass total with no per-request detail may cover the same tokens.
    if (
      usage === undefined ||
      launch.sessions.some((id) => readSessions.has(id))
    ) {
      incomplete++;
      continue;
    }
    addToModel(sum.byModel, usage.model, usage.tokens);
    if (!usage.complete) incomplete++;
  }
  return incomplete;
}

/** Each dispatch stage's anatomy: a session goes to the launch that names it, else to `interactive`. */
function dispatchStages(
  facts: CapacityFacts,
  sessions: readonly AttributedSession[],
): StageAnatomy[] {
  const sums = new Map<DispatchStage, StageSum>(
    DISPATCH_STAGES.map((s) => [s, new StageSum()]),
  );
  const read = new Set<LaunchFacts>();
  const readSessions = new Set<string>();
  for (const s of sessions) {
    if (s.telemetry.requests === 0) continue;
    readSessions.add(s.session);
    if (s.launch !== undefined) read.add(s.launch);
    sums
      .get(s.launch?.action ?? "interactive")
      ?.add(s.session, s.telemetry.byModel);
  }
  return DISPATCH_STAGES.flatMap((stage) => {
    const launches = facts.launches.filter(
      (l) => l.action === stage && inWindow(l.createdMs, facts.window),
    );
    const sum = sums.get(stage) as StageSum;
    if (stage === "epic-accept" && launches.length === 0 && sum.sessions === 0)
      return [];
    return [
      stageOf(
        { stage },
        sum,
        stage === "interactive" ? null : launches.length,
        addRecordedUsage(sum, launches, read, readSessions),
      ),
    ];
  });
}

/** A review's identity: its export, and its id there. */
function reviewKey(row: ReviewRow): string {
  return `${row.input}\u0000${row.reviewId}`;
}

/** The reviewer's stage by tier: each review counted once, whatever models it used. */
function reviewStages(facts: CapacityFacts): StageAnatomy[] {
  if (facts.reviewSources.length === 0) return [];
  return REVIEW_TIERS.map((tier) => {
    const byReview = new Map<string, Map<string, TokenAnatomy>>();
    for (const row of facts.reviews) {
      if (row.tier !== tier) continue;
      const key = reviewKey(row);
      const models = byReview.get(key) ?? new Map<string, TokenAnatomy>();
      addToModel(models, row.model, row.tokens);
      byReview.set(key, models);
    }
    const sum = new StageSum();
    for (const [key, models] of byReview)
      sum.add(key, Object.fromEntries(models));
    return stageOf({ stage: REVIEW_STAGE, tier }, sum, byReview.size, 0);
  });
}

/** The nearest-rank percentile `p` of sorted `values`. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] as number;
}

/** A change in how many launches run at a moment: one starts or ends. */
interface Activation {
  atMs: number;
  delta: number;
}

/**
 * Every moment the launches running changes, the earliest first, with the
 * changes at one moment summed. A launch in the window runs from when it
 * started, or from the window's start while it started before it, to when it
 * ended, or past the window's end while no end is recorded. So the count
 * after a moment's changes is the count at that moment: a launch that ends
 * as another starts is neither running then, and a launch that starts then
 * is.
 */
function activations(
  launches: readonly LaunchFacts[],
  window: CapacityWindow,
): Activation[] {
  const changes = new Map<number, number>();
  for (const launch of launches) {
    changes.set(launch.createdMs, (changes.get(launch.createdMs) ?? 0) + 1);
    const end = endOf(launch, window);
    changes.set(end, (changes.get(end) ?? 0) - 1);
  }
  return [...changes]
    .map(([atMs, delta]) => ({ atMs, delta }))
    .sort((a, b) => a.atMs - b.atMs);
}

/** How many launches ran at once, sampled every `CONCURRENCY_STEP_MIN` minutes over the window. */
export function concurrency(
  launches: readonly LaunchFacts[],
  window: CapacityWindow,
): ConcurrencyPercentiles {
  const step = CONCURRENCY_STEP_MIN * 60_000;
  const changes = activations(launches, window);
  const samples: number[] = [];
  let running = 0;
  let at = 0;
  for (let t = window.sinceMs; t < window.untilMs; t += step) {
    while (at < changes.length && (changes[at] as Activation).atMs <= t)
      running += (changes[at++] as Activation).delta;
    samples.push(Math.max(0, running));
  }
  samples.sort((a, b) => a - b);
  return {
    p50: percentile(samples, 50),
    p75: percentile(samples, 75),
    p90: percentile(samples, 90),
    p95: percentile(samples, 95),
    p99: percentile(samples, 99),
    max: samples.at(-1) ?? 0,
    samples: samples.length,
    stepMinutes: CONCURRENCY_STEP_MIN,
  };
}

/** An hour of the report window: when it starts, and its peak concurrency. */
export interface ConcurrencyHour {
  atMs: number;
  launches: number;
}

/**
 * The launches running at once in each hour of the window: the hour's peak,
 * not its mean, so a burst inside an hour is not averaged away. The first
 * bucket starts where the window does, so the series is at most one bucket an
 * hour and a week is at most 168.
 */
export function concurrencyHours(
  launches: readonly LaunchFacts[],
  window: CapacityWindow,
): ConcurrencyHour[] {
  const step = CONCURRENCY_HOUR_MINUTES * 60_000;
  const changes = activations(launches, window);
  const hours: ConcurrencyHour[] = [];
  let running = 0;
  let at = 0;
  for (let from = window.sinceMs; from < window.untilMs; from += step) {
    const to = Math.min(from + step, window.untilMs);
    // Every change at or before the hour's start has happened, so the hour
    // begins with the launches running then; only a change inside it can
    // raise its peak.
    while (at < changes.length && (changes[at] as Activation).atMs <= from)
      running += (changes[at++] as Activation).delta;
    let peak = running;
    while (at < changes.length && (changes[at] as Activation).atMs < to) {
      running += (changes[at++] as Activation).delta;
      peak = Math.max(peak, running);
    }
    hours.push({ atMs: from, launches: Math.max(0, peak) });
  }
  return hours;
}

function couplingOf(facts: CapacityFacts): Coupling {
  const inside = facts.launches.filter((l) =>
    inWindow(l.createdMs, facts.window),
  );
  const countOf = (action: LaunchFacts["action"]) =>
    inside.filter((l) => l.action === action).length;
  const pickups = countOf("pickup");
  const per = (n: number) => (pickups === 0 ? null : round(n / pickups, 3));
  const reviews = new Set(facts.reviews.map(reviewKey));
  return {
    pickups,
    rearmPerPickup: per(countOf("rearm")),
    followupPerPickup: per(countOf("followup")),
    takeoverPerPickup: per(countOf("takeover")),
    reviewPerPickup:
      facts.reviewSources.length === 0 ? null : per(reviews.size),
    concurrency: concurrency(facts.launches, facts.window),
    openLaunches: inside.filter((l) => l.endedMs === null).length,
  };
}

/** A frontier model's share of a mechanical stage, at or past the finding's share. */
function frontierFindings(stage: StageAnatomy): Finding[] {
  if (stage.stage === REVIEW_STAGE || !MECHANICAL_STAGES.includes(stage.stage))
    return [];
  return stage.models
    .filter(
      (m) =>
        m.tier !== null &&
        FRONTIER_TIERS.includes(m.tier) &&
        m.sharePct >= FRONTIER_SHARE_MIN_PCT,
    )
    .map((m) => ({
      kind: "frontier-on-mechanical-stage",
      subject: stage.stage,
      model: m.model,
      valuePct: m.sharePct,
      thresholdPct: FRONTIER_SHARE_MIN_PCT,
    }));
}

/** A stage the cache hardly serves, once its input is large enough to matter. */
function lowCacheFindings(stage: StageAnatomy): Finding[] {
  const hit = stage.cacheHitPct;
  if (
    hit === null ||
    hit >= LOW_CACHE_HIT_PCT ||
    anatomyInput(stage.tokens) < LOW_CACHE_MIN_INPUT
  )
    return [];
  const subject =
    stage.tier === undefined ? stage.stage : `${stage.stage}:${stage.tier}`;
  return [
    {
      kind: "low-cache-hit",
      subject,
      valuePct: hit,
      thresholdPct: LOW_CACHE_HIT_PCT,
    },
  ];
}

/** An account held at its safety ceiling past the outage share. */
function ceilingFindings(account: AccountTelemetry): Finding[] {
  const pct = account.safetyCeilingPct;
  return pct !== null && pct > SAFETY_CEILING_OUTAGE_PCT
    ? [
        {
          kind: "safety-ceiling-outage",
          subject: account.name,
          valuePct: pct,
          thresholdPct: SAFETY_CEILING_OUTAGE_PCT,
        },
      ]
    : [];
}

/** The waste and leak findings over the accounts and stages. */
function findingsOf(
  accounts: readonly AccountTelemetry[],
  stages: readonly StageAnatomy[],
): Finding[] {
  return [
    ...stages.flatMap((stage) => [
      ...lowCacheFindings(stage),
      ...frontierFindings(stage),
    ]),
    ...accounts.flatMap(ceilingFindings),
  ];
}

/** The report from `facts`. */
export function buildCapacitySnapshot(facts: CapacityFacts): CapacitySnapshot {
  const sessions = attribute(facts);
  const accounts = accountsOf(facts, sessions);
  const stages = [...dispatchStages(facts, sessions), ...reviewStages(facts)];
  return {
    schema: CAPACITY_SCHEMA,
    generatedAt: isoFromMs(facts.nowMs),
    window: {
      since: isoFromMs(facts.window.sinceMs),
      until: isoFromMs(facts.window.untilMs),
      days: round(days(facts.window)),
    },
    accounts,
    stages,
    reviewSources: facts.reviewSources,
    coupling: couplingOf(facts),
    findings: findingsOf(accounts, stages),
    unread: facts.unread,
  };
}
