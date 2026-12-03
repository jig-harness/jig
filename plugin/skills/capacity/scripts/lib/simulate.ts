/**
 * The capacity simulator's arithmetic: what an account mix serves of a
 * week's work when development (`pickup`) throughput is scaled, from a
 * `capacity-snapshot/v1` report and the plan catalog. The HTML page runs
 * this file itself, transpiled and inlined by `render.ts`, so the page and
 * the tests run one copy of it. It therefore imports nothing at run time
 * (type imports are removed when it is transpiled) and reads no clock, file
 * or network.
 *
 * - **Demand.** Each stage's tokens a week, split into model tiers by the
 *   stage's models: frontier (M0's strategic and judgment), mid (execution),
 *   mechanical (scout), and unclassified for a model outside Jig's families.
 *   The stages a pickup brings (`pickup`, `rearm`, `followup`, `takeover`,
 *   `ai-review`) scale with the development multiplier; `steward` and
 *   `interactive` stay as measured.
 * - **Supply.** Each line of the mix is a plan and a count of accounts on
 *   it, serving the tiers its plan covers with its weekly tokens; a
 *   per-token plan serves without a cap and costs what it serves. A line
 *   whose weekly tokens are unknown serves nothing, and the result says so.
 * - **Allocation.** Tier by tier, frontier first, a tier's demand is served
 *   by the lines that cover it, the narrowest flat-rate line first and the
 *   per-token lines last; what no line serves is the tier's deficit.
 * - **Guardrails.** The monthly cost against a budget, a plan's per-person
 *   seat limit and the constraints its vendor states, one account carrying
 *   most of a tier, and the traps the catalog names for a model on a plan.
 */
import type { CapacitySnapshot } from "../../../../shared/capacity/snapshot.ts";

export type SimTier = "frontier" | "mid" | "mechanical" | "unclassified";
export const SIM_TIERS: readonly SimTier[] = [
  "frontier",
  "mid",
  "mechanical",
  "unclassified",
];

/** The stages a pickup brings; every other stage is held as measured. */
export const COUPLED_STAGES: readonly string[] = [
  "pickup",
  "rearm",
  "followup",
  "takeover",
  "ai-review",
];

/** The share of a tier one account may carry before it is a single point of failure, in percent. */
export const SPOF_SHARE_PCT = 50;
/** The highest multiplier the search tries. */
export const MAX_MULTIPLIER = 10;
const WEEK_DAYS = 7;
const MONTH_WEEKS = 30 / 7;

export interface CatalogSource {
  url: string;
  /** The day the page was read, `YYYY-MM-DD`. */
  readOn: string;
}

export interface TokenPrices {
  /** Prices per million tokens; `null` where the vendor states none. */
  uncached: number | null;
  cacheWrite: number | null;
  cacheRead: number | null;
  output: number | null;
  currency: string;
  source: CatalogSource;
}

export interface CatalogPlan {
  id: string;
  vendor: string;
  name: string;
  billing: "flat" | "per-token";
  /** A flat plan's price a month for one account; `null` amount when unverified. */
  price: {
    amount: number | null;
    currency: string;
    source: CatalogSource | null;
  };
  /** A per-token plan's prices. */
  tokenPrices: TokenPrices | null;
  tiers: SimTier[];
  /** Tokens one account serves a week; `null` when unknown. */
  weeklyTokens: number | null;
  /** Accounts one person may hold; `null` when the vendor states no number. */
  seatLimitPerPerson: number | null;
  /** The usage the vendor states, as written; shown, never computed with. */
  allowance: { text: string; source: CatalogSource } | null;
  constraints: {
    text: string;
    source: CatalogSource;
    /** The count of accounts above which the constraint is shown. */
    appliesAbove: number;
  }[];
}

export interface CatalogTrap {
  id: string;
  /** A regular expression a model identifier is matched against, ignoring case. */
  model: string;
  /** The plans the trap is about. */
  plans: string[];
  text: string;
  sources: CatalogSource[];
}

export interface Catalog {
  version: 1;
  plans: CatalogPlan[];
  traps: CatalogTrap[];
  /** Which plan each of the snapshot's accounts is on, by account name. */
  accounts: Record<string, string>;
}

export interface MixLine {
  /** A catalog plan's id, or `account:<name>` for an account no plan names. */
  plan: string;
  count: number;
  /** Overrides the plan's weekly tokens for this line. */
  weeklyTokens?: number | null;
}

export interface Scenario {
  devMultiplier: number;
  mix: MixLine[];
  /** The monthly budget; `null` for none. */
  budget: number | null;
  budgetCurrency: string;
  /** People the accounts belong to, for seat limits. */
  persons: number;
}

export interface Warning {
  kind: "budget" | "seat-limit" | "constraint" | "spof" | "trap" | "unknown";
  text: string;
  /** The vendor pages the warning rests on; none for one the simulator works out. */
  sources: CatalogSource[];
}

export interface TierResult {
  tier: SimTier;
  demand: number;
  served: number;
  deficit: number;
  /** What the lines that cover the tier still have after the allocation; `null` when one of them serves without a cap. */
  surplus: number | null;
}

export interface LineResult {
  plan: string;
  label: string;
  count: number;
  capacity: number | null;
  used: number;
  /** Monthly cost; `null` when a price is unknown. */
  monthlyCost: number | null;
  currency: string;
}

export interface SimResult {
  multiplier: number;
  tiers: TierResult[];
  lines: LineResult[];
  /** The largest multiplier the mix serves with no deficit, to two places; `MAX_MULTIPLIER` when it serves all of them. */
  maxSustainable: number;
  /** The tier that runs short first above `maxSustainable`, and the stage that brings most of its demand; `null` when none does. */
  bottleneck: { tier: SimTier; stage: string } | null;
  monthlyCost: number | null;
  warnings: Warning[];
  /** Whether every line's capacity and price is known. */
  complete: boolean;
}

/** An M0 tier as the simulator groups it. */
export function simTier(m0: string | null): SimTier {
  if (m0 === "strategic" || m0 === "judgment") return "frontier";
  if (m0 === "execution") return "mid";
  if (m0 === "scout") return "mechanical";
  return "unclassified";
}

function stageTotal(tokens: Record<string, number>): number {
  return (
    (tokens.uncached ?? 0) +
    (tokens.cacheWrite ?? 0) +
    (tokens.cacheRead ?? 0) +
    (tokens.output ?? 0) +
    (tokens.reasoning ?? 0)
  );
}

/** Each stage's tokens a week by tier, as measured. */
export function weeklyDemand(
  snapshot: CapacitySnapshot,
): { stage: string; coupled: boolean; byTier: Record<SimTier, number> }[] {
  const days = snapshot.window.days > 0 ? snapshot.window.days : 1;
  return snapshot.stages.map((s) => {
    const byTier: Record<SimTier, number> = {
      frontier: 0,
      mid: 0,
      mechanical: 0,
      unclassified: 0,
    };
    for (const m of s.models)
      byTier[simTier(m.tier)] +=
        (stageTotal(m.tokens as unknown as Record<string, number>) *
          WEEK_DAYS) /
        days;
    const stage = s.tier === undefined ? s.stage : `${s.stage}:${s.tier}`;
    return { stage, coupled: COUPLED_STAGES.includes(s.stage), byTier };
  });
}

/** The demand by tier and stage at `multiplier`. */
export function demandAt(
  demand: ReturnType<typeof weeklyDemand>,
  multiplier: number,
): { stage: string; byTier: Record<SimTier, number> }[] {
  return demand.map((d) => {
    const scale = d.coupled ? multiplier : 1;
    const byTier = { ...d.byTier };
    for (const tier of SIM_TIERS) byTier[tier] = d.byTier[tier] * scale;
    return { stage: d.stage, byTier };
  });
}

interface Line {
  plan: string;
  label: string;
  count: number;
  tiers: SimTier[];
  /** Weekly tokens for the whole line; `Infinity` for a per-token plan; `null` unknown. */
  capacity: number | null;
  catalog: CatalogPlan | null;
}

/** The planned lines of `mix`. */
export function linesOf(catalog: Catalog, mix: readonly MixLine[]): Line[] {
  return mix.map((m) => {
    const plan = catalog.plans.find((p) => p.id === m.plan) ?? null;
    const perAccount =
      m.weeklyTokens !== undefined
        ? m.weeklyTokens
        : (plan?.weeklyTokens ?? null);
    const capacity =
      plan?.billing === "per-token"
        ? Number.POSITIVE_INFINITY
        : perAccount === null
          ? null
          : perAccount * m.count;
    return {
      plan: m.plan,
      label:
        plan !== null
          ? `${plan.vendor} ${plan.name}`
          : m.plan.startsWith("account:")
            ? `${m.plan.slice("account:".length)} (no catalog plan)`
            : m.plan,
      count: m.count,
      tiers: plan === null ? [...SIM_TIERS] : plan.tiers,
      capacity,
      catalog: plan,
    };
  });
}

function covers(line: Line, tier: SimTier): boolean {
  return tier === "unclassified" || line.tiers.includes(tier);
}

/** The order a tier's lines are drawn on: flat-rate before per-token, the narrowest first. */
function drawOrder(lines: readonly Line[]): Line[] {
  return [...lines].sort((a, b) => {
    const aToken = a.capacity === Number.POSITIVE_INFINITY ? 1 : 0;
    const bToken = b.capacity === Number.POSITIVE_INFINITY ? 1 : 0;
    return aToken - bToken || a.tiers.length - b.tiers.length;
  });
}

/** Serve `byTier` from `lines`, tier by tier; what each line served and each tier's result. */
export function allocate(
  lines: readonly Line[],
  byTier: Record<SimTier, number>,
): { tiers: TierResult[]; used: Map<Line, number> } {
  const used = new Map<Line, number>(lines.map((l) => [l, 0]));
  const left = (l: Line) => (l.capacity ?? 0) - (used.get(l) ?? 0);
  const tiers = SIM_TIERS.map((tier) => {
    const demand = byTier[tier];
    let rest = demand;
    const eligible = drawOrder(lines.filter((l) => covers(l, tier)));
    for (const line of eligible) {
      const take = Math.min(rest, Math.max(0, left(line)));
      used.set(line, (used.get(line) ?? 0) + take);
      rest -= take;
    }
    return { tier, demand, served: demand - rest, deficit: rest, eligible };
  });
  return {
    used,
    tiers: tiers.map(({ eligible, ...t }) => ({
      ...t,
      surplus: eligible.some((l) => l.capacity === Number.POSITIVE_INFINITY)
        ? null
        : eligible.reduce((sum, l) => sum + Math.max(0, left(l)), 0),
    })),
  };
}

function sumTiers(
  demand: readonly { byTier: Record<SimTier, number> }[],
): Record<SimTier, number> {
  const total: Record<SimTier, number> = {
    frontier: 0,
    mid: 0,
    mechanical: 0,
    unclassified: 0,
  };
  for (const d of demand)
    for (const tier of SIM_TIERS) total[tier] += d.byTier[tier];
  return total;
}

/** The deficit a tolerance treats as none: a millionth of the demand. */
function short(tiers: readonly TierResult[]): boolean {
  return tiers.some((t) => t.deficit > Math.max(1, t.demand * 1e-6));
}

/** The largest multiplier, to two places, at which `lines` serve the demand. */
export function maxSustainable(
  demand: ReturnType<typeof weeklyDemand>,
  lines: readonly Line[],
): number {
  const shortAt = (m: number) =>
    short(allocate(lines, sumTiers(demandAt(demand, m))).tiers);
  if (shortAt(0)) return 0;
  if (!shortAt(MAX_MULTIPLIER)) return MAX_MULTIPLIER;
  let low = 0;
  let high = MAX_MULTIPLIER;
  while (high - low > 0.005) {
    const mid = (low + high) / 2;
    if (shortAt(mid)) high = mid;
    else low = mid;
  }
  return Math.floor(low * 100) / 100;
}

/** The first multiplier above `at`, in hundredths, at which a tier runs short, and its result; `null` when none does up to `MAX_MULTIPLIER`. */
function firstShort(
  demand: ReturnType<typeof weeklyDemand>,
  lines: readonly Line[],
  at: number,
) {
  for (let m = Math.round(at * 100) + 1; m <= MAX_MULTIPLIER * 100; m++) {
    const scaled = demandAt(demand, m / 100);
    const tiers = allocate(lines, sumTiers(scaled)).tiers;
    if (short(tiers)) return { scaled, tiers };
  }
  return null;
}

/** The tier short first above `at`, and the stage bringing most of its demand. */
export function bottleneck(
  demand: ReturnType<typeof weeklyDemand>,
  lines: readonly Line[],
  at: number,
): { tier: SimTier; stage: string } | null {
  const found = firstShort(demand, lines, at);
  if (found === null) return null;
  const worst = [...found.tiers].sort((a, b) => b.deficit - a.deficit)[0];
  if (worst === undefined) return null;
  const stage = [...found.scaled].sort(
    (a, b) => b.byTier[worst.tier] - a.byTier[worst.tier],
  )[0];
  return { tier: worst.tier, stage: stage?.stage ?? "" };
}

/** A per-token line's monthly cost for `tokens` a week, priced at the snapshot's mix of uncached, cache and output tokens. */
function tokenCost(
  prices: TokenPrices,
  tokens: number,
  mixShare: Record<string, number>,
): number | null {
  const parts: [number | null, number][] = [
    [prices.uncached, mixShare.uncached ?? 0],
    [prices.cacheWrite, mixShare.cacheWrite ?? 0],
    [prices.cacheRead, mixShare.cacheRead ?? 0],
    [prices.output, (mixShare.output ?? 0) + (mixShare.reasoning ?? 0)],
  ];
  let perMillion = 0;
  for (const [price, share] of parts) {
    if (share === 0) continue;
    if (price === null) return null;
    perMillion += price * share;
  }
  return (perMillion * tokens * MONTH_WEEKS) / 1e6;
}

/** The snapshot's tokens as shares of the whole, by what they bill as. */
export function anatomyShares(
  snapshot: CapacitySnapshot,
): Record<string, number> {
  const sum: Record<string, number> = {
    uncached: 0,
    cacheWrite: 0,
    cacheRead: 0,
    output: 0,
    reasoning: 0,
  };
  for (const s of snapshot.stages)
    for (const key of Object.keys(sum))
      sum[key] =
        (sum[key] ?? 0) +
        ((s.tokens as unknown as Record<string, number>)[key] ?? 0);
  const total = stageTotal(sum);
  const shares: Record<string, number> = {};
  for (const [key, value] of Object.entries(sum))
    shares[key] = total === 0 ? 0 : value / total;
  return shares;
}

function lineCost(
  line: Line,
  used: number,
  shares: Record<string, number>,
): { cost: number | null; currency: string } {
  const plan = line.catalog;
  if (plan === null) return { cost: null, currency: "" };
  if (plan.billing === "per-token")
    return plan.tokenPrices === null
      ? { cost: null, currency: "" }
      : {
          cost: tokenCost(plan.tokenPrices, used, shares),
          currency: plan.tokenPrices.currency,
        };
  return {
    cost: plan.price.amount === null ? null : plan.price.amount * line.count,
    currency: plan.price.currency,
  };
}

/** How many accounts the mix holds on each catalog plan. */
function planCounts(
  lines: readonly Line[],
): { count: number; plan: CatalogPlan }[] {
  const counts = new Map<string, { count: number; plan: CatalogPlan }>();
  for (const line of lines) {
    if (line.catalog === null) continue;
    const entry = counts.get(line.plan) ?? { count: 0, plan: line.catalog };
    entry.count += line.count;
    counts.set(line.plan, entry);
  }
  return [...counts.values()];
}

/** One plan's seat-limit warning, and its terms past their count. */
function onePlanWarnings(
  count: number,
  plan: CatalogPlan,
  persons: number,
): Warning[] {
  const name = `${plan.vendor} ${plan.name}`;
  const limit = plan.seatLimitPerPerson;
  const seat: Warning[] =
    limit !== null && count > limit * persons
      ? [
          {
            kind: "seat-limit",
            text: `${count} accounts on ${name}, which allows ${limit} per person (${persons} ${persons === 1 ? "person" : "people"}).`,
            sources: plan.price.source === null ? [] : [plan.price.source],
          },
        ]
      : [];
  const terms = plan.constraints
    .filter((c) => count > c.appliesAbove)
    .map(
      (c): Warning => ({
        kind: "constraint",
        text: `${name} (${count} accounts): ${c.text}`,
        sources: [c.source],
      }),
    );
  return [...seat, ...terms];
}

function planWarnings(lines: readonly Line[], persons: number): Warning[] {
  return planCounts(lines).flatMap(({ count, plan }) =>
    onePlanWarnings(count, plan, persons),
  );
}

/** The share of `t`'s capacity each one-account line holds past `SPOF_SHARE_PCT`, as warnings. */
function tierSpof(t: TierResult, lines: readonly Line[]): Warning[] {
  const eligible = lines.filter((l) => covers(l, t.tier) && l.count > 0);
  if (eligible.some((l) => l.capacity === Number.POSITIVE_INFINITY)) return [];
  const total = eligible.reduce((sum, l) => sum + (l.capacity ?? 0), 0);
  const shareOf = (line: Line) => {
    if (eligible.length === 1) return 100;
    return total === 0 ? 0 : (100 * (line.capacity ?? 0)) / total;
  };
  return eligible
    .filter((line) => line.count === 1 && shareOf(line) > SPOF_SHARE_PCT)
    .map((line) => ({
      kind: "spof",
      text: `One account (${line.label}) holds ${Math.round(shareOf(line))}% of the capacity for the ${t.tier} tier: when it is walled or signed out, most of that work stops.`,
      sources: [],
    }));
}

/**
 * A tier one account holds up: the only line that covers it is one
 * account, or one account has more than `SPOF_SHARE_PCT` of the capacity
 * that covers it. A tier a per-token line also covers has no such account.
 */
function spofWarnings(
  tiers: readonly TierResult[],
  lines: readonly Line[],
): Warning[] {
  return tiers
    .filter((t) => t.demand > 0 && t.tier !== "unclassified")
    .flatMap((t) => tierSpof(t, lines));
}

function trapWarnings(
  catalog: Catalog,
  lines: readonly Line[],
  models: readonly string[],
): Warning[] {
  const warnings: Warning[] = [];
  const plans = new Set(lines.map((l) => l.plan));
  for (const trap of catalog.traps) {
    if (!trap.plans.some((p) => plans.has(p))) continue;
    let pattern: RegExp;
    try {
      pattern = new RegExp(trap.model, "i");
    } catch {
      continue;
    }
    const hit = models.find((m) => pattern.test(m));
    if (hit === undefined && models.length > 0) continue;
    warnings.push({ kind: "trap", text: trap.text, sources: trap.sources });
  }
  return warnings;
}

/** The scenario's monthly cost, in the budget's currency, and what it could not price. */
function costs(
  results: readonly LineResult[],
  scenario: Scenario,
): { total: number | null; warnings: Warning[] } {
  let total = 0;
  const unknown: string[] = [];
  for (const r of results) {
    if (r.monthlyCost === null || r.currency !== scenario.budgetCurrency)
      unknown.push(r.label);
    else total += r.monthlyCost;
  }
  const warnings: Warning[] = [];
  if (unknown.length > 0)
    warnings.push({
      kind: "unknown",
      text: `Not priced in ${scenario.budgetCurrency}: ${unknown.join(", ")}. The monthly cost leaves them out.`,
      sources: [],
    });
  if (scenario.budget !== null && total > scenario.budget)
    warnings.push({
      kind: "budget",
      text: `The mix costs ${total.toFixed(2)} ${scenario.budgetCurrency} a month, over the budget of ${scenario.budget.toFixed(2)}.`,
      sources: [],
    });
  return { total: unknown.length > 0 ? null : total, warnings };
}

/** The scenario's result: tiers served, the sustainable multiplier, the bottleneck, the cost and the warnings. */
export function simulate(
  snapshot: CapacitySnapshot,
  catalog: Catalog,
  scenario: Scenario,
): SimResult {
  const demand = weeklyDemand(snapshot);
  const lines = linesOf(catalog, scenario.mix);
  const { tiers, used } = allocate(
    lines,
    sumTiers(demandAt(demand, scenario.devMultiplier)),
  );
  const shares = anatomyShares(snapshot);
  const lineResults: LineResult[] = lines.map((l) => {
    const cost = lineCost(l, used.get(l) ?? 0, shares);
    return {
      plan: l.plan,
      label: l.label,
      count: l.count,
      capacity: l.capacity === Number.POSITIVE_INFINITY ? null : l.capacity,
      used: used.get(l) ?? 0,
      monthlyCost: cost.cost,
      currency: cost.currency,
    };
  });
  const max = maxSustainable(demand, lines);
  const models = [
    ...new Set(snapshot.stages.flatMap((s) => s.models.map((m) => m.model))),
  ];
  const cost = costs(lineResults, scenario);
  const unknownCapacity = lines.filter((l) => l.capacity === null);
  const warnings = [
    ...cost.warnings,
    ...planWarnings(lines, scenario.persons),
    ...spofWarnings(tiers, lines),
    ...trapWarnings(catalog, lines, models),
  ];
  if (unknownCapacity.length > 0)
    warnings.push({
      kind: "unknown",
      text: `Weekly tokens unknown for ${unknownCapacity.map((l) => l.label).join(", ")}: they serve nothing here until a number is entered.`,
      sources: [],
    });
  return {
    multiplier: scenario.devMultiplier,
    tiers,
    lines: lineResults,
    maxSustainable: max,
    bottleneck: bottleneck(demand, lines, max),
    monthlyCost: cost.total,
    warnings,
    complete:
      unknownCapacity.length === 0 &&
      lineResults.every((r) => r.monthlyCost !== null),
  };
}

/**
 * The weekly tokens an account served, estimated from its quota reading:
 * its tokens a week over the share of a weekly window it had spent; `null`
 * without a weekly window reading or with under 5% spent.
 */
export function estimatedWeeklyTokens(
  account: CapacitySnapshot["accounts"][number],
  windowDays: number,
): number | null {
  const weekly = account.quota.reading?.windows.find(
    (w) => w.windowMinutes === WEEK_DAYS * 24 * 60,
  );
  if (weekly === undefined || weekly.usedPercent < 5 || windowDays <= 0)
    return null;
  const perWeek =
    (stageTotal(account.tokens as unknown as Record<string, number>) *
      WEEK_DAYS) /
    windowDays;
  return Math.round(perWeek / (weekly.usedPercent / 100));
}

/** The mix the page starts from: each account on its catalog plan, or a line of its own. */
export function startingMix(
  snapshot: CapacitySnapshot,
  catalog: Catalog,
): MixLine[] {
  const mix: MixLine[] = [];
  for (const account of snapshot.accounts) {
    const plan = catalog.accounts[account.name];
    const estimate = estimatedWeeklyTokens(account, snapshot.window.days);
    const known =
      plan !== undefined && catalog.plans.some((p) => p.id === plan);
    const line: MixLine = {
      plan: known ? (plan as string) : `account:${account.name}`,
      count: 1,
    };
    if (estimate !== null || !known) line.weeklyTokens = estimate;
    mix.push(line);
  }
  return mix;
}
